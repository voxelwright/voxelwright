// Live combat and sports tools for San Francisco (#166): a lightsaber driven through `core.wasm`'s
// melee arena (`melee_*`, engine/core/src/melee_ffi.rs), a rifle, a rocket launcher, a thermal
// laser, a grapple / tow cable and a tennis court, each a small state machine, drawn together in one
// depth-tested pass of glowing capsules in linear HDR.
//
// Nothing here reaches into main.ts: the world is met through `CombatToolCallbacks`, so wiring it is
// creating the tools, forwarding input, calling `update` each frame and `draw` after the scene.
// The state machines run without a device (Node tests pass `null`), and an idle `draw` begins no pass.
import { FAR, NEAR, shader, type Target } from '../probe/gpu.ts'
import type { View } from './march.ts'
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import { REACTIVE_FORMAT } from './taa.ts'
import type { BulletImpactMaterial, CombatSound, FirearmId } from './sound/combat.ts'
import { SABER_GRIP_LOCAL, type WeaponAction } from './weapon-pose.ts'
import { WEAPON_MESHES, type WeaponMount, type WeaponToolName } from './weapon-mesh.ts'
import { MAT } from './ray-hit.ts'
import type { BoneId } from './ragdoll-bridge.ts'
import type { ShooterTelemetry, ZoomStage } from './hud-shell.ts'
import type {
  CourtSurface,
  SportsWasm,
  TennisCourtController,
  TennisCourtEvent,
  TennisScoreSnapshot,
  RallyPhase,
} from './sports-court.ts'

export type { FirearmId }
export type Vec3 = readonly [number, number, number]
type V3 = [number, number, number]
type Q = [number, number, number, number]

export const FIREARM_IDS: readonly FirearmId[] = ['sixSeven', 'deagle', 'mac10', 'ak47', 'awp']
export type ToolName = WeaponToolName
export const TOOLS: readonly ToolName[] = ['saber', 'rifle', 'sixSeven', 'deagle', 'mac10', 'ak47', 'awp', 'rocket', 'laser', 'grapple', 'tennis']

/** Speed fraction below which moving inaccuracy drops to zero (~34% of weapon max mobility speed). */
export const ACCURATE_SPEED_RATIO = 0.34

export interface WeaponDef {
  readonly id: FirearmId
  readonly name: string
  readonly category: 'pistol' | 'smg' | 'rifle' | 'sniper'
  /** `'semi'` requires trigger release between shots; `'auto'` fires while held; `'bolt'` cycles bolt after each shot. */
  readonly fireMode: 'semi' | 'auto' | 'bolt'
  readonly magSize: number
  readonly reserveMax: number
  /** Cyclic fire rate in rounds per minute (`cycleInterval = 60 / rpm` s). */
  readonly rpm: number
  /** Full reload duration (s). */
  readonly reloadSec: number
  /** Bolt-action cycle duration (s, 0 for semi/auto). */
  readonly boltSec: number
  /** Core ballistics caliber ID passed to `ballistics_fire` (0=9mm, 1=5.56/7.62, 2=.50, 5=5.7mm AP, 6=.338 Sniper). */
  readonly ballisticCaliber: number
  /** Impact audio / decal tier (`0` light, `1` rifle, `2` heavy). */
  readonly impactCaliber: 0 | 1 | 2
  /** Bullet muzzle velocity (cells/s, 10 cells = 1 m). */
  readonly muzzleSpeed: number
  /** Maximum raycast/tracer range (cells). */
  readonly range: number
  /** Max on-foot run speed while carrying this weapon (cells/s; unarmed base is 45 cells/s). */
  readonly maxMoveSpeed: number
  /** Max on-foot speed while scoped (cells/s). */
  readonly scopedMoveSpeed: number
  /** Standing hipfire base inaccuracy half-angle (rad). */
  readonly baseInaccuracyRad: number
  /** Standing scoped base inaccuracy half-angle (rad). */
  readonly scopedInaccuracyRad: number
  /** Inaccuracy reduction while crouched on the ground (rad). */
  readonly crouchBonusRad: number
  /** Minimum inaccuracy floor (rad). */
  readonly minInaccuracyRad: number
  /** Peak moving inaccuracy penalty at `speed >= maxMoveSpeed` (rad). */
  readonly moveInaccuracyRad: number
  /** Peak moving inaccuracy penalty while scoped (rad). */
  readonly scopedMoveInaccuracyRad: number
  /** Airborne inaccuracy penalty (rad). */
  readonly airInaccuracyRad: number
  /** Per-shot firing bloom added to fire inaccuracy (rad). */
  readonly fireInaccuracyRad: number
  /** Maximum accumulated firing bloom (rad). */
  readonly maxFireInaccuracyRad: number
  /** Exponential recoil & inaccuracy recovery time constant while standing (s). */
  readonly recoveryStandSec: number
  /** Exponential recoil & inaccuracy recovery time constant while crouching (s). */
  readonly recoveryCrouchSec: number
  /** Fraction of bullet recoil pitch/yaw applied visually to camera viewkick (0.5 matches standard 2:1 recoil-to-viewkick scale). */
  readonly viewKickScale: number
  /** Muzzle flash visual radius (cells) and HDR linear RGB color. */
  readonly flashRadius: number
  readonly flashColor: Vec3
  /** Scope magnification factors (`[1]` unscoped, `[1, 2.2, 4.5]` for 2-stage sniper scope). */
  readonly zoomFactors: readonly number[]
  /** Gunshot audio cue key on `CombatSound`. */
  readonly soundCue: FirearmId
  /**
   * Deterministic cumulative angular spray table: `[pitchDeg, yawDeg]` per shot (`0..magSize-1`)
   * in world degrees (`+pitchDeg` up, `+yawDeg` right). Shot `0` is `[0, 0]`; counter-pulling the
   * mouse by `(-pitchDeg, -yawDeg)` along `m_yaw = 0.022°` keeps consecutive bullets tight on target.
   */
  readonly sprayPattern: readonly (readonly [number, number])[]
}

/**
 * Extensible data-driven firearm registry (#863).
 * Adding a new firearm requires only adding a `WeaponDef` entry here (or via `registerWeapon`) and its carried mesh.
 */
export const WEAPONS: Record<FirearmId, WeaponDef> = {
  sixSeven: {
    id: 'sixSeven',
    name: '6.7 Pistol',
    category: 'pistol',
    fireMode: 'semi',
    magSize: 20,
    reserveMax: 100,
    rpm: 400, // 0.150 s semi-auto cadence
    reloadSec: 2.2,
    boltSec: 0,
    ballisticCaliber: 5, // 5.7 mm high-velocity AP
    impactCaliber: 0,
    muzzleSpeed: 6500,
    range: 3600,
    maxMoveSpeed: 43.2,
    scopedMoveSpeed: 43.2,
    baseInaccuracyRad: 0.0042,
    scopedInaccuracyRad: 0.0042,
    crouchBonusRad: 0.0014,
    minInaccuracyRad: 0.0022,
    moveInaccuracyRad: 0.0085, // high moving accuracy
    scopedMoveInaccuracyRad: 0.0085,
    airInaccuracyRad: 0.048,
    fireInaccuracyRad: 0.0065,
    maxFireInaccuracyRad: 0.032,
    recoveryStandSec: 0.18, // fast recoil recovery
    recoveryCrouchSec: 0.14,
    viewKickScale: 0.5,
    flashRadius: 0.34,
    flashColor: [2.8, 2.0, 0.9],
    zoomFactors: [1],
    soundCue: 'sixSeven',
    sprayPattern: [
      [0.0, 0.0],
      [0.65, 0.06],
      [1.25, -0.08],
      [1.8, 0.14],
      [2.25, -0.18],
      [2.65, 0.22],
      [2.98, -0.24],
      [3.24, 0.28],
      [3.42, -0.32],
      [3.56, 0.3],
      [3.65, -0.26],
      [3.72, 0.34],
      [3.78, -0.38],
      [3.82, 0.35],
      [3.85, -0.3],
      [3.88, 0.28],
      [3.9, -0.34],
      [3.92, 0.32],
      [3.94, -0.25],
      [3.95, 0.2],
    ],
  },
  deagle: {
    id: 'deagle',
    name: 'Deagle .50',
    category: 'pistol',
    fireMode: 'semi',
    magSize: 7,
    reserveMax: 35,
    rpm: 267, // ~0.225 s semi-auto cadence
    reloadSec: 2.2,
    boltSec: 0,
    ballisticCaliber: 2, // .50 heavy hand cannon
    impactCaliber: 2,
    muzzleSpeed: 8800,
    range: 4200,
    maxMoveSpeed: 41.4,
    scopedMoveSpeed: 41.4,
    baseInaccuracyRad: 0.0018, // pinpoint stationary / counter-strafed first shot
    scopedInaccuracyRad: 0.0018,
    crouchBonusRad: 0.0008,
    minInaccuracyRad: 0.001,
    moveInaccuracyRad: 0.038,
    scopedMoveInaccuracyRad: 0.038,
    airInaccuracyRad: 0.115,
    fireInaccuracyRad: 0.048, // heavy spam penalty
    maxFireInaccuracyRad: 0.12,
    recoveryStandSec: 0.52, // ~0.45-0.55 s long recovery punishing spam
    recoveryCrouchSec: 0.36,
    viewKickScale: 0.55,
    flashRadius: 0.62,
    flashColor: [3.6, 2.3, 0.85],
    zoomFactors: [1],
    soundCue: 'deagle',
    sprayPattern: [
      [0.0, 0.0],
      [3.2, 0.35],
      [6.1, -0.65],
      [8.5, 0.95],
      [10.4, -1.2],
      [11.8, 1.35],
      [12.8, -1.15],
    ],
  },
  mac10: {
    id: 'mac10',
    name: 'Mac-10',
    category: 'smg',
    fireMode: 'auto',
    magSize: 30,
    reserveMax: 100,
    rpm: 800, // exact 0.075 s cadence
    reloadSec: 2.1,
    boltSec: 0,
    ballisticCaliber: 0, // 9mm / .45 SMG
    impactCaliber: 0,
    muzzleSpeed: 4200,
    range: 3000,
    maxMoveSpeed: 43.2,
    scopedMoveSpeed: 43.2,
    baseInaccuracyRad: 0.0068,
    scopedInaccuracyRad: 0.0068,
    crouchBonusRad: 0.002,
    minInaccuracyRad: 0.004,
    moveInaccuracyRad: 0.011, // tight close-range moving accuracy
    scopedMoveInaccuracyRad: 0.011,
    airInaccuracyRad: 0.042,
    fireInaccuracyRad: 0.0042,
    maxFireInaccuracyRad: 0.03,
    recoveryStandSec: 0.16, // rapid reset
    recoveryCrouchSec: 0.13,
    viewKickScale: 0.45,
    flashRadius: 0.36,
    flashColor: [2.9, 2.0, 0.75],
    zoomFactors: [1],
    soundCue: 'mac10',
    sprayPattern: [
      [0.0, 0.0],
      [0.65, 0.12],
      [1.4, 0.32],
      [2.2, 0.65],
      [3.05, 1.1],
      [3.85, 1.55],
      [4.6, 1.95],
      [5.25, 2.1],
      [5.8, 1.65],
      [6.25, 0.85],
      [6.55, -0.15],
      [6.75, -1.15],
      [6.88, -1.95],
      [6.95, -2.45],
      [7.0, -2.35],
      [7.02, -1.7],
      [7.05, -0.75],
      [7.08, 0.35],
      [7.1, 1.35],
      [7.12, 2.2],
      [7.15, 2.65],
      [7.16, 2.45],
      [7.18, 1.75],
      [7.18, 0.85],
      [7.2, -0.2],
      [7.2, -1.15],
      [7.22, -1.85],
      [7.22, -2.1],
      [7.24, -1.55],
      [7.25, -0.7],
    ],
  },
  ak47: {
    id: 'ak47',
    name: 'AK47',
    category: 'rifle',
    fireMode: 'auto',
    magSize: 30,
    reserveMax: 90,
    rpm: 600, // exact 0.100 s cadence
    reloadSec: 2.4,
    boltSec: 0,
    ballisticCaliber: 1, // 7.62 / 5.56 rifle
    impactCaliber: 1,
    muzzleSpeed: 9400,
    range: 4000,
    maxMoveSpeed: 38.7,
    scopedMoveSpeed: 38.7,
    baseInaccuracyRad: 0.002, // sharp 1-tap headshot accuracy
    scopedInaccuracyRad: 0.002,
    crouchBonusRad: 0.0009,
    minInaccuracyRad: 0.0011,
    moveInaccuracyRad: 0.068, // severe moving inaccuracy unless counter-strafed
    scopedMoveInaccuracyRad: 0.068,
    airInaccuracyRad: 0.11,
    fireInaccuracyRad: 0.0024,
    maxFireInaccuracyRad: 0.015,
    recoveryStandSec: 0.34,
    recoveryCrouchSec: 0.26,
    viewKickScale: 0.5,
    flashRadius: 0.48,
    flashColor: [3.2, 2.1, 0.8],
    zoomFactors: [1],
    soundCue: 'ak47',
    // Iconic 30-round inverted-7 / T spray pattern (degrees: [+pitch up, +yaw right]).
    sprayPattern: [
      [0.0, 0.0],      // 1: dead center first tap
      [1.05, 0.05],    // 2: steep climb
      [2.45, 0.14],    // 3
      [4.05, 0.24],    // 4
      [5.65, 0.36],    // 5
      [7.15, 0.72],    // 6: climb curves right
      [8.45, 1.32],    // 7
      [9.45, 1.98],    // 8
      [10.15, 2.38],   // 9: right apex
      [10.55, 1.85],   // 10: begins hard left sweep
      [10.75, 0.92],   // 11
      [10.85, -0.28],  // 12
      [10.92, -1.48],  // 13
      [10.98, -2.48],  // 14
      [11.02, -3.12],  // 15
      [11.05, -3.38],  // 16: left apex
      [11.02, -3.05],  // 17: begins hard right sweep
      [10.95, -2.18],  // 18
      [10.88, -1.02],  // 19
      [10.8, 0.28],    // 20
      [10.72, 1.48],   // 21
      [10.66, 2.48],   // 22
      [10.62, 3.16],   // 23
      [10.58, 3.46],   // 24: far right apex
      [10.62, 3.1],    // 25: final hook back left
      [10.68, 2.28],   // 26
      [10.74, 1.32],   // 27
      [10.8, 0.42],    // 28
      [10.84, -0.38],  // 29
      [10.88, -0.96],  // 30
    ],
  },
  awp: {
    id: 'awp',
    name: 'AWP',
    category: 'sniper',
    fireMode: 'bolt',
    magSize: 5,
    reserveMax: 30,
    rpm: 60 / 1.45, // 1.45 s bolt-action cycle
    reloadSec: 3.5,
    boltSec: 1.45,
    ballisticCaliber: 6, // .338 magnum massive penetration & knockdown
    impactCaliber: 2,
    muzzleSpeed: 9800,
    range: 8000,
    maxMoveSpeed: 36.0,
    scopedMoveSpeed: 18.0,
    baseInaccuracyRad: 0.052, // severe unscoped hipfire inaccuracy
    scopedInaccuracyRad: 0.0004, // pinpoint scoped stationary accuracy
    crouchBonusRad: 0.0002,
    minInaccuracyRad: 0.00025,
    moveInaccuracyRad: 0.085,
    scopedMoveInaccuracyRad: 0.065, // severe moving inaccuracy even while scoped
    airInaccuracyRad: 0.13,
    fireInaccuracyRad: 0.035,
    maxFireInaccuracyRad: 0.065,
    recoveryStandSec: 0.42,
    recoveryCrouchSec: 0.34,
    viewKickScale: 0.6,
    flashRadius: 0.72,
    flashColor: [4.0, 2.6, 1.0],
    zoomFactors: [1, 2.2, 4.5],
    soundCue: 'awp',
    sprayPattern: [
      [0.0, 0.0],
      [4.2, 0.4],
      [6.4, -0.5],
      [7.8, 0.6],
      [8.6, -0.4],
    ],
  },
}

const extraWeapons = new Map<string, WeaponDef>()

/** Registers an additional custom firearm definition into the extensible weapon roster at runtime. */
export function registerWeapon(def: WeaponDef): void {
  if (def.id in WEAPONS) {
    ;(WEAPONS as Record<string, WeaponDef>)[def.id] = def
  } else {
    extraWeapons.set(def.id, def)
  }
}

/** Resolves a `ToolName` to its canonical `FirearmId` (`'rifle'` aliases `'ak47'`), or `null` for non-firearms. */
export function firearmIdOf(tool: ToolName | null | undefined): FirearmId | null {
  if (!tool) return null
  if (tool === 'rifle') return 'ak47'
  if (tool in WEAPONS) return tool as FirearmId
  return null
}

/** Looks up a firearm definition by id or `'rifle'` alias. */
export function getWeaponDef(id: ToolName | string | null | undefined): WeaponDef | null {
  if (!id) return null
  if (id === 'rifle') return WEAPONS.ak47
  if (id in WEAPONS) return WEAPONS[id as FirearmId]
  return extraWeapons.get(id) ?? null
}

export interface MovementSample {
  /** Horizontal on-foot speed (cells/s). */
  readonly speed: number
  /** Whether the character has no foot on ground. */
  readonly airborne: boolean
  /** Whether crouch is held on foot. */
  readonly crouching: boolean
}

export interface WeaponTelemetry extends ShooterTelemetry {
  /** Full deterministic angular recoil offset `[pitchDeg, yawDeg]` applied to bullets (degrees). */
  readonly recoilDeg: readonly [number, number]
  readonly recoilIndex: number
  readonly maxMoveSpeed: number
  readonly boltProgress: number
  readonly reloading: boolean
  readonly reloadProgress: number
}

/**
 * Pure tactical inaccuracy evaluator (#863):
 * `inaccuracy = baseInaccuracy + crouchBonus + moveInaccuracy(speed, maxWeaponSpeed) + airInaccuracy + fireInaccuracy`
 * with exact zero moving penalty at or below `ACCURATE_SPEED_RATIO` (34%) of `maxWeaponSpeed`.
 */
export function computeWeaponInaccuracy(
  spec: WeaponDef,
  params: {
    moveSpeed: number
    airborne: boolean
    crouching: boolean
    scoped: boolean
    fireInaccuracyRad: number
  },
): {
  spreadRad: number
  movePenaltyRad: number
  airPenaltyRad: number
  accurateThreshold: number
  maxMoveSpeed: number
  accurate: boolean
} {
  const speed = Number.isFinite(params.moveSpeed) && params.moveSpeed > 0 ? params.moveSpeed : 0
  const fire = Number.isFinite(params.fireInaccuracyRad) && params.fireInaccuracyRad > 0 ? params.fireInaccuracyRad : 0
  const hasScope = spec.zoomFactors.length > 1
  const scoped = hasScope && params.scoped
  const maxMoveSpeed = scoped ? spec.scopedMoveSpeed : spec.maxMoveSpeed
  const accurateThreshold = ACCURATE_SPEED_RATIO * maxMoveSpeed
  const base = scoped ? spec.scopedInaccuracyRad : spec.baseInaccuracyRad
  const crouchAdj = params.crouching && !params.airborne ? -spec.crouchBonusRad : 0
  const standingBase = Math.max(spec.minInaccuracyRad, base + crouchAdj)
  let movePenaltyRad = 0
  if (!params.airborne && speed > accurateThreshold) {
    const moveMax = scoped ? spec.scopedMoveInaccuracyRad : spec.moveInaccuracyRad
    const frac = Math.min(1.25, (speed - accurateThreshold) / Math.max(1e-4, maxMoveSpeed - accurateThreshold))
    movePenaltyRad = moveMax * Math.pow(frac, 1.35)
  }
  const airPenaltyRad = params.airborne ? spec.airInaccuracyRad : 0
  const spreadRad = standingBase + movePenaltyRad + airPenaltyRad + fire
  const accurate = !params.airborne && speed <= accurateThreshold && fire <= 0.006 && (!hasScope || scoped)
  return { spreadRad, movePenaltyRad, airPenaltyRad, accurateThreshold, maxMoveSpeed, accurate }
}

/** Deterministic lookup of cumulative spray offset `[pitchDeg, yawDeg]` at `recoilIndex`. */
export function sampleRecoilPattern(spec: WeaponDef, recoilIndex: number): readonly [number, number] {
  const table = spec.sprayPattern
  if (table.length === 0) return [0, 0]
  const idx = Math.max(0, Math.min(table.length - 1, Math.floor(recoilIndex)))
  return table[idx]
}

/**
 * Rotates a unit aim direction `dir` by `(pitchDeg, yawDeg)` in world angular units matching
 * `main.ts`'s camera convention (`yaw = atan2(dx, -dz)`, `pitch = asin(dy)`, `+pitch` up, `+yaw` right).
 * Pulling the camera by `(-pitchDeg, -yawDeg)` cancels this offset 1:1 to floating-point precision.
 */
export function applyAngularOffset(dir: Vec3, pitchDeg: number, yawDeg: number): V3 {
  const d = unit(dir)
  const pRad = (Number.isFinite(pitchDeg) ? pitchDeg : 0) * (Math.PI / 180)
  const yRad = (Number.isFinite(yawDeg) ? yawDeg : 0) * (Math.PI / 180)
  if (Math.abs(pRad) < 1e-12 && Math.abs(yRad) < 1e-12) return d
  const horiz = Math.hypot(d[0], d[2])
  if (horiz > 1e-4) {
    const basePitch = Math.asin(clamp(d[1], -1, 1))
    const baseYaw = Math.atan2(d[0], -d[2])
    const pitch = clamp(basePitch + pRad, -1.55, 1.55)
    const yaw = baseYaw + yRad
    const cp = Math.cos(pitch)
    return [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp]
  }
  const { fwd, right, up } = eyeFrame(d)
  const d1 = add(mul(fwd, Math.cos(yRad)), mul(right, Math.sin(yRad)))
  return unit(add(mul(d1, Math.cos(pRad)), mul(up, Math.sin(pRad))))
}

// ── Melee arena bridge (core.wasm `melee_*`) ────────────────────────────────

export const MELEE_KIND = { fist: 0, sledgehammer: 1, knife: 2, longsword: 3, battleAxe: 4, shield: 5, lightsaber: 6 } as const
export type MeleeKindName = keyof typeof MELEE_KIND
export const MELEE_GROUND = { none: 0, plane: 1, world: 2 } as const
export type MeleeGround = keyof typeof MELEE_GROUND

import type { CoreSubset } from './core-abi.d.ts'
import { createRenderPipelineAsync } from './pipeline-registry.ts'

export type MeleeExports = CoreSubset<
  | 'melee_reset' | 'melee_set_ground' | 'melee_spawn' | 'melee_remove' | 'melee_count'
  | 'melee_ignite' | 'melee_set_color' | 'melee_set_hand' | 'melee_step' | 'melee_drive_hand'
  | 'melee_events_ptr' | 'melee_events_len' | 'melee_glow_ptr' | 'melee_glow_count'
  | 'melee_pose_room' | 'melee_pose' | 'melee_blade'
>

const MELEE_NAMES: readonly (keyof MeleeExports)[] = [
  'melee_reset', 'melee_set_ground', 'melee_spawn', 'melee_remove', 'melee_count', 'melee_ignite', 'melee_set_color',
  'melee_set_hand', 'melee_step', 'melee_drive_hand', 'melee_events_ptr', 'melee_events_len', 'melee_glow_ptr',
  'melee_glow_count', 'melee_pose_room', 'melee_pose', 'melee_blade',
]

export function hasMeleeExports(x: unknown): x is MeleeExports {
  const e = x as Record<string, unknown> | null | undefined
  return !!e && e.memory instanceof WebAssembly.Memory && MELEE_NAMES.every((n) => typeof e[n] === 'function')
}

export type MeleeEvent =
  | { type: 'blunt'; weaponId: number; targetId: number | null; pos: V3; normal: V3; impulse: number; shock: number }
  | { type: 'crush'; cell: V3; push: V3 }
  | { type: 'parry'; pos: V3; normal: V3; impulse: number; sparks: number }
  | { type: 'slice'; targetId: number | null; point: V3; normal: V3; energy: number; plasma: boolean }
  | { type: 'stab-in'; weaponId: number; targetId: number | null; entry: V3; axis: V3; depth: number }
  | { type: 'stab-out'; weaponId: number; targetId: number | null }
  | { type: 'kerf'; point: V3; normal: V3; energy: number; cells: Int32Array; heated: Int32Array }
  | { type: 'ignite'; cell: V3 }
  | { type: 'plasma-clash'; pos: V3; intensity: number; pitchShift: number }

export interface MeleePose { pos: V3; rot: Q; extension: number; tipSpeed: number }
export interface MeleeBlade { emitter: V3; tip: V3; radius: number; color: V3; lit: boolean }

/** Decodes the arena's packed records (layout in melee_ffi.rs). Unknown types are skipped by their length. */
export function decodeMeleeEvents(words: Uint32Array): MeleeEvent[] {
  const f = new Float32Array(words.buffer, words.byteOffset, words.length)
  const i32 = new Int32Array(words.buffer, words.byteOffset, words.length)
  const v = (at: number): V3 => [f[at], f[at + 1], f[at + 2]]
  const c = (at: number): V3 => [i32[at], i32[at + 1], i32[at + 2]]
  const id = (w: number) => (w === 0xffffffff ? null : w)
  const out: MeleeEvent[] = []
  let i = 0
  while (i < words.length) {
    const ty = words[i] & 0xff, n = words[i] >>> 8, p = i + 1
    if (p + n > words.length) break
    switch (ty) {
      case 1: out.push({ type: 'blunt', weaponId: words[p], targetId: id(words[p + 1]), pos: v(p + 2), normal: v(p + 5), impulse: f[p + 8], shock: f[p + 9] }); break
      case 2: out.push({ type: 'crush', cell: c(p), push: v(p + 3) }); break
      case 3: out.push({ type: 'parry', pos: v(p), normal: v(p + 3), impulse: f[p + 6], sparks: words[p + 7] }); break
      case 4: out.push({ type: 'slice', targetId: id(words[p]), point: v(p + 1), normal: v(p + 4), energy: f[p + 7], plasma: words[p + 8] !== 0 }); break
      case 5: out.push({ type: 'stab-in', weaponId: words[p], targetId: id(words[p + 1]), entry: v(p + 2), axis: v(p + 5), depth: f[p + 8] }); break
      case 6: out.push({ type: 'stab-out', weaponId: words[p], targetId: id(words[p + 1]) }); break
      case 7: {
        const cells = words[p + 7], heated = words[p + 8], at = p + 9
        out.push({
          type: 'kerf', point: v(p), normal: v(p + 3), energy: f[p + 6],
          cells: i32.slice(at, at + cells * 3), heated: i32.slice(at + cells * 3, at + (cells + heated) * 3),
        })
        break
      }
      case 8: out.push({ type: 'ignite', cell: c(p) }); break
      case 9: out.push({ type: 'plasma-clash', pos: v(p), intensity: f[p + 3], pitchShift: f[p + 4] }); break
    }
    i = p + n
  }
  return out
}

/** Typed wrapper over the arena: reads `memory.buffer` only after each call and copies out what it reads. */
export class MeleeWasm {
  readonly raw: MeleeExports
  constructor(source: MeleeExports | WebAssembly.Instance) {
    const e = source instanceof WebAssembly.Instance ? source.exports : source
    if (!hasMeleeExports(e)) throw new Error('core.wasm is missing the melee_* exports (engine/core/src/melee_ffi.rs)')
    this.raw = e
  }
  reset(): void { this.raw.melee_reset() }
  setGround(mode: MeleeGround, y = 0): void { this.raw.melee_set_ground(MELEE_GROUND[mode], Math.floor(y)) }
  spawn(kind: MeleeKindName, pos: Vec3, rot: readonly number[] = [0, 0, 0, 1]): number {
    return this.raw.melee_spawn(MELEE_KIND[kind], pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3]) >>> 0
  }
  remove(id: number): boolean { return this.raw.melee_remove(id) === 1 }
  count(): number { return this.raw.melee_count() }
  /** Returns the blade's extension now (0..1), or -1 for no such weapon. */
  ignite(id: number, on: boolean): number { return this.raw.melee_ignite(id, on ? 1 : 0) }
  setColor(id: number, rgb: Vec3): boolean { return this.raw.melee_set_color(id, rgb[0], rgb[1], rgb[2]) === 1 }
  setHand(id: number, pos: Vec3, rot: readonly number[], dt: number): boolean {
    return this.raw.melee_set_hand(id, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3], dt) === 1
  }
  step(dt: number): MeleeEvent[] {
    const n = this.raw.melee_step(dt)
    return n > 0 ? this.events() : []
  }
  /** One weapon's frame: hand moved and the arena stepped. Null if the weapon is gone. */
  driveHand(id: number, pos: Vec3, rot: readonly number[], dt: number): MeleeEvent[] | null {
    const n = this.raw.melee_drive_hand(id, pos[0], pos[1], pos[2], rot[0], rot[1], rot[2], rot[3], dt)
    if (n < 0) return null
    return n > 0 ? this.events() : []
  }
  private events(): MeleeEvent[] {
    const len = this.raw.melee_events_len(), ptr = this.raw.melee_events_ptr() >>> 0
    return decodeMeleeEvents(new Uint32Array(this.raw.memory.buffer, ptr, len).slice())
  }
  /** Glowing kerf cells after the last step: `(x, y, z, heat)` each, a copy. */
  glow(): Float32Array {
    const n = this.raw.melee_glow_count(), ptr = this.raw.melee_glow_ptr() >>> 0
    return n > 0 ? new Float32Array(this.raw.memory.buffer, ptr, n * 4).slice() : new Float32Array(0)
  }
  pose(id: number): MeleePose | null {
    // A null pointer asks the arena to keep the pose in its own room (`melee_pose_room`).
    if (this.raw.melee_pose(id, 0) !== 1) return null
    const room = new Float32Array(this.raw.memory.buffer, this.raw.melee_pose_room() >>> 0, 9)
    return { pos: [room[0], room[1], room[2]], rot: [room[3], room[4], room[5], room[6]], extension: room[7], tipSpeed: room[8] }
  }
  blade(id: number): MeleeBlade | null {
    const ptr = this.raw.melee_blade(id) >>> 0
    if (!ptr) return null
    const b = new Float32Array(this.raw.memory.buffer, ptr, 11)
    return { emitter: [b[0], b[1], b[2]], tip: [b[3], b[4], b[5]], radius: b[6], color: [b[7], b[8], b[9]], lit: b[10] > 0.5 }
  }
}

// ── What the tools ask of the world ─────────────────────────────────────────

export interface RayHit {
  /** Where the ray met something, in cells. */
  pos: Vec3
  /** The surface's unit normal there. */
  normal: Vec3
  dist: number
  /** A body's id if it met a loose body (`0` or absent: the world's own cells). */
  bodyId?: number
  /** Glass or a mirror: a laser reflects off it. */
  mirror?: boolean
  /** Hard enough for a grazing bullet to ricochet, as with steel or stone. */
  hard?: boolean
  /** Seed of an NPC (`folkSeen`) if the ray met a pedestrian. */
  npcSeed?: number
  /** Exact bone known for firearm impacts along the muzzle ray. */
  npcBone?: BoneId
  npcAlreadyRagdoll?: boolean
  /** Street vehicle metadata if the ray met a vehicle in `streetLife`. */
  car?: { id: number; kind: 'parked' | 'traffic' | 'cable' | 'tram'; living: boolean; emergency?: 'police' | 'ambulance' }
  /** Core material id (0..15) or semantic impact material for per-material hit audio (#861). */
  material?: number | BulletImpactMaterial
}

export interface BeamSegment { a: Vec3; b: Vec3; reflected?: boolean }

/** One end of a cable: a point in the world, on a loose body (`bodyId`) or on the static world (`0`). */
export interface CableAnchor { pos: Vec3; bodyId: number }

/**
 * Third-person character holding the equipped weapon when the player's own figure is visible.
 * Returning null (first-person view, flying camera, vehicle, or headless tests) keeps first-person
 * eye-relative weapon placement.
 */
export interface WeaponHolder {
  /** World-space position of the character's feet (cells). */
  feet: Vec3
  /** World-space `handR` attachment origin on the character's right forearm (cells). */
  handPos: Vec3
  /** World-space unit basis of `handR`: right (+X), up (+Y, toward elbow), back (+Z). Forward out of hand is `-handUp`. */
  handRight: Vec3
  handUp: Vec3
  handBack: Vec3
  /** Character facing yaw (radians, 0 north / -Z). */
  yaw: number
}

export interface CombatToolCallbacks {
  /** Third-person holder when the player's character figure is drawn; null in first-person or flying mode. */
  holder?(): WeaponHolder | null
  /** The page can draw saber and racket meshes in the explicit on-foot first-person view. */
  viewWeaponMesh?(): boolean
  /** The core instance that hosts the melee arena (the page's or a worker's). Without it the saber is drawn but cuts nothing. */
  melee?: MeleeWasm | MeleeExports | WebAssembly.Instance | null
  /** Where the arena's blades meet the world (default `world`: the solver's cells in that instance). `plane` asks `groundAt`. */
  meleeGround?: MeleeGround
  /** The sports core for the tennis court (`SportsWasm` over core.wasm). */
  sports?: SportsWasm | null
  combatAudio?: Partial<CombatSound> | null
  emitSparks?(at: Vec3, dir: Vec3, count: number, color: Vec3): void
  /** Spawns soft depth-faded forward-scattering impact dust/smoke clouds on firearm hits (#1566). */
  emitImpactDust?(at: Vec3, normal: Vec3, material: number | BulletImpactMaterial | undefined, caliber: 0 | 1 | 2): void
  /** First thing along a ray within `maxDist` cells. Without it shots fly to their range and lasers go straight. */
  raycast?(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null
  /** Firearm impact query with exact bone hits and cover occlusion. Defaults to the ordinary raycast. */
  firearmRaycast?(origin: Vec3, dir: Vec3, maxDist: number): RayHit | null
  /** Height of the ground's top (cells) at a column, for `meleeGround: 'plane'` and the tennis court. */
  groundAt?(x: number, z: number): number
  /** Cells a blade carved out of the world (x, y, z triplets): the page edits them out. */
  carveCells?(cells: Int32Array): void
  /** The swept blade this frame, for loose bodies it passes through (core `bodies_carve_capsule`). */
  carveCapsule?(a: Vec3, b: Vec3, radius: number): void
  igniteCell?(cell: Vec3): void
  /** Launches the physical round and hands the host the same contact used for tracer and impact foley. */
  ballisticsFire?(caliber: number, origin: Vec3, dir: Vec3, hit: RayHit | null): number
  /** core `shockwave_blast`. */
  shockwaveBlast?(at: Vec3, radius: number, pressure: number, shrapnel: number): number
  /** Called when a rocket detonates against a raycast hit (`hit`, incoming `dir`). */
  onRocketHit?(hit: RayHit, dir: Vec3): void
  /** core `beams_fire`: its segment count, or the segments themselves when the host can read them. */
  beamsFire?(origin: Vec3, dir: Vec3, power: number, dt: number): number | readonly BeamSegment[] | void
  /** core `joints_add_rope`. Returns the joint id, `0` if refused. */
  jointsAddRope?(a: CableAnchor, b: CableAnchor, maxLen: number, breakForce: number): number
  /** core `joints_remove`. Removes an evicted or cleared rope joint from the solver. */
  jointsRemove?(jointId: number): number | boolean | void
  /** core `joints_set_winch` (cells/s, positive reels in). */
  jointsSetWinch?(jointId: number, speed: number): number | boolean
  /** Where an anchor is now (it moves with its body). Without it an anchor stays where it was set. */
  anchorAt?(anchor: CableAnchor): Vec3 | null
  /** Every racket, bounce, net, fault and point on the court, for a HUD. */
  onTennisEvent?(event: TennisCourtEvent): void
}

export interface CombatToolsOptions {
  /** Plasma colour of the saber (linear RGB; brightness is added by the renderer). */
  saberColor?: Vec3
  courtSurface?: CourtSurface
  /** World cell scale relative to 10 cm cells (`1` normally; `?fine=1/2` passes `2` or `4` and disables tennis loudly). */
  cellScale?: number
  /** Deterministic PRNG seed for firearm spread dispersion (default `0x5eeda11`). */
  seed?: number
  /** Whether stochastic spread dispersion is added atop angular recoil (default `true`). */
  spreadEnabled?: boolean
}

export interface CombatToolsState {
  tool: ToolName | null
  saber: { id: number; physics: boolean; ignited: boolean; extension: number; tipSpeed: number; swinging: boolean; carved: number; clashes: number }
  rifle: { shots: number; tracers: number; ricochets: number }
  /** Live firearm telemetry when a firearm is equipped, else null (#863). */
  firearm: WeaponTelemetry | null
  /** Normalized barrel heat (0..1) of the active firearm for shimmer & thermal signatures (#1566). */
  barrelHeat: number
  rocket: { fired: number; inFlight: number; blasts: number }
  laser: { firing: boolean; segments: number; reflections: number }
  grapple: { phase: 'idle' | 'anchored' ; cables: number; refused: number; pending: Vec3 | null; winch: number }
  tennis: { ready: boolean; phase: RallyPhase | 'off'; ballId: number; score: TennisScoreSnapshot | null; hits: number; bounces: number }
  glowCells: number
}

export interface CombatHeatWake {
  readonly a: readonly [number, number, number]
  readonly b: readonly [number, number, number]
  readonly radius: number
  readonly strength: number
}

export interface CombatReticleTarget {
  readonly origin: readonly [number, number, number]
  readonly pos: readonly [number, number, number]
  readonly normal: readonly [number, number, number]
  readonly dir: readonly [number, number, number]
  readonly dist: number
  readonly spreadRad: number
  readonly onHostile: boolean
}

export interface CombatOpticsFeed {
  readonly barrelHeat: number
  readonly barrelPos: readonly [number, number, number] | null
  readonly barrelDir: readonly [number, number, number] | null
  readonly wakes: readonly CombatHeatWake[]
  readonly reticle: CombatReticleTarget | null
  readonly adsActive: boolean
  readonly reducedFlash: boolean
}

export interface CombatTools {
  readonly tool: ToolName | null
  select(tool: ToolName | null): void
  /** Primary input: a click (down) and its release (up). What it does depends on the tool. */
  primary(eye: Vec3, dir: Vec3, down: boolean): void
  /** Holding aim narrows the view. Only a dedicated scope replaces the shoulder camera. */
  setAim(held: boolean): boolean
  zoomBy(direction: 1 | -1): boolean
  readonly raised: boolean
  readonly shoulderZoom: number
  /** Tap input: saber on/off, AWP 2-stage scope cycle, grapple cancel, tennis new match. */
  secondary(eye: Vec3, dir: Vec3): void
  /** Starts reloading the active firearm (`KeyR`); returns true if a reload began. */
  reload(): boolean
  /** Cycles scope zoom stage (`0 -> 1 -> 2 -> 0`) for scoped firearms (AWP) and returns the new stage. */
  cycleZoom(): ZoomStage
  /** Feeds live on-foot movement state (speed in cells/s, airborne, crouching) into firearm inaccuracy (#863). */
  setMovement(sample: Partial<MovementSample>): void
  /** Live firearm telemetry (spread, recoil, zoom, mag/reserve, accuracy threshold) for shooter HUD & viewkick. */
  telemetry(): WeaponTelemetry | null
  /** Scroll or keys: reels the newest cable in (positive) or out. */
  reel(amount: number): void
  ignite(on?: boolean): void
  swing(): void
  fireRifle(eye: Vec3, dir: Vec3): void
  /** Adds a world-space bullet tracer streak (e.g. for police/NPC shootouts). */
  addTracer(from: Vec3, to: Vec3, opts?: { speed?: number; ricochet?: boolean }): void
  fireRocket(eye: Vec3, dir: Vec3): void
  fireLaser(eye: Vec3, dir: Vec3, dt: number): void
  stopLaser(): void
  grappleClick(eye: Vec3, dir: Vec3): 'anchored' | 'linked' | 'missed' | 'refused'
  tennisSetup(at: Vec3): boolean
  tennisClick(eye: Vec3, dir: Vec3): 'serve' | 'swing' | 'off'
  /** Advances every tool by `dt` seconds with the eye where it is now. */
  update(dt: number, eye: Vec3, dir: Vec3): void
  /** What would be drawn now: `count` primitives of `PRIM_FLOATS` each, relative to `eye`. */
  drawList(eye: Vec3, forward: Vec3): { data: Float32Array; count: number }
  /** Preview the eye-relative prop at the next combat step without advancing simulation. */
  viewWeapon(eye: Vec3, forward: Vec3, dt: number): WeaponMount | null
  /** Uploads instance/uniform data; returns true when primitives are ready for `record(pass)`. */
  prepare(to: Target, view: View, time?: number): boolean
  /** Records prepared combat tool primitives into an active colour-only (or colour + reactive) render pass. */
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, time?: number): void
  /** Emits bounded 2-frame dynamic muzzle-flash bounce lights into `LocalLights` (#1566). */
  emitLights(sink: LocalLightSink): void
  /** Enables or disables WCAG-safe reduced-flash mode (disables muzzle bounce lights & damps flash spikes). */
  setReducedFlash(on: boolean): void
  readonly reducedFlash: boolean
  /** Zero-GC snapshot of barrel heat, tracer heat wakes, and projected reticle target for `combat-optics.ts` (#1566). */
  opticsFeed(eye: Vec3, forward: Vec3): CombatOpticsFeed
  /** Live weapon action snapshot for animating a third-person character (`peekDt` previews the upcoming step). */
  action(peekDt?: number): WeaponAction
  /** Empties live projectiles, cables, sparks, flashes and visual state (on world Reset). Pass `removeJoints = true` to also call `jointsRemove` for each cable. */
  clear(removeJoints?: boolean): void
  state(): CombatToolsState
  destroy(): void
}

// ── Small vector and quaternion helpers ─────────────────────────────────────

const add = (a: Vec3, b: Vec3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: Vec3, b: Vec3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const mul = (a: Vec3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: Vec3, b: Vec3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2])
const unit = (a: Vec3, fallback: Vec3 = [0, 0, -1]): V3 => {
  const l = len(a)
  return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : [fallback[0], fallback[1], fallback[2]]
}
const lerp = (a: Vec3, b: Vec3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))
const reflect = (d: Vec3, n: Vec3): V3 => sub(d, mul(n, 2 * dot(d, n)))

/** The eye's frame from where it looks: right and up with the world's up kept up. */
export function eyeFrame(dir: Vec3): { fwd: V3; right: V3; up: V3 } {
  const fwd = unit(dir)
  let right = cross(fwd, [0, 1, 0])
  if (len(right) < 1e-4) right = [1, 0, 0]
  right = unit(right)
  return { fwd, right, up: cross(right, fwd) }
}

/** A rotation taking local +Y to `y` and local +Z as near `z` as it can be. */
export function quatFromYZ(y: Vec3, z: Vec3): Q {
  const Y = unit(y, [0, 1, 0])
  let Z = sub(z, mul(Y, dot(z, Y)))
  if (len(Z) < 1e-5) Z = Math.abs(Y[0]) < 0.9 ? cross([1, 0, 0], Y) : cross([0, 0, 1], Y)
  Z = unit(Z)
  const X = cross(Y, Z)
  // Columns X, Y, Z form the rotation matrix.
  const m00 = X[0], m01 = Y[0], m02 = Z[0], m10 = X[1], m11 = Y[1], m12 = Z[1], m20 = X[2], m21 = Y[2], m22 = Z[2]
  const tr = m00 + m11 + m22
  let q: Q
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]
  }
  const l = Math.hypot(q[0], q[1], q[2], q[3])
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
}

export function quatTurn(q: readonly number[], v: Vec3): V3 {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + y * tz - z * ty, v[1] + w * ty + z * tx - x * tz, v[2] + w * tz + x * ty - y * tx]
}

// ── Tuning (cells: 10 cm; seconds) ──────────────────────────────────────────

/** How long a saber swing takes, and how long the blade comes back to ready after it. */
export const SWING_TIME = 0.26, RECOVER_TIME = 0.22
/** A 5.56 mm round's speed, the tracer streak's length and how far a shot is traced. */
export const BULLET_SPEED = 9400, TRACER_LENGTH = 70, RIFLE_RANGE = 4000
/** A rocket's speed, its longest flight, cadence cooldown (s, caps fire below 3 flashes/s), and the blast it makes. */
export const ROCKET_SPEED = 650, ROCKET_FLIGHT = 6, ROCKET_RADIUS = 40, ROCKET_PRESSURE = 8, ROCKET_COOLDOWN = 0.35
export const LASER_RANGE = 512, LASER_BOUNCES = 6, LASER_POWER = 150
export const CABLE_MAX = 8, WINCH_SPEED = 30
/** How long one reel input winds the winch before it stops by itself (s). */
export const REEL_HOLD = 0.25
/** A hand this far from its weapon (cells) has jumped: the weapon is put back in it. */
export const RESPAWN_GAP = 20
const RETURN_DELAY = 0.12
/** An assisted return's ball speed (cells/s, ~100 km/h) and where it lands, as a fraction of the far half-court. */
export const RALLY_SPEED = 280, RALLY_DEPTH = 0.70

/** Floats per drawn primitive: a (xyz, radius), b (xyz, radius), premultiplied colour (rgb, alpha), look (core, falloff, depth softness, mode). */
export const PRIM_FLOATS = 16
const MOST_PRIMS = 8192
/** Minimum interval (s) between full-amplitude muzzle bounce flashes to keep large-area luminance changes below 3 Hz (WCAG 2.3.1). */
export const MUZZLE_FLASH_MIN_INTERVAL_SEC = 0.34
/** Single-shot muzzle-flash bounce light duration in seconds (~2 frames at 60 Hz; frame-rate independent, #1566). */
export const MUZZLE_BOUNCE_DURATION_SEC = 0.036
/** Continuous flat-plateau auto-fire muzzle glow hold + smooth fade time (s) eliminating > 3 Hz flashing during rapid bursts. */
export const MUZZLE_AUTO_HOLD_SEC = 0.26
/** Flat sustain plateau (s) inside steady auto-fire mode so 8+ rounds/s bursts hold 0% ripple before fading smoothly to zero. */
export const MUZZLE_AUTO_PLATEAU_SEC = 0.14

const STEEL: Vec3 = [0.42, 0.44, 0.47]
const BALL_YELLOW: Vec3 = [0.75, 1.0, 0.08]
const HOT: Vec3 = [1.0, 0.36, 0.06]

interface Tracer { a: V3; b: V3; born: number; speed: number; life: number; wakeLife: number; ricochet: boolean; caliber: number }
interface MuzzleBounceLight {
  pos: V3
  color: V3
  range: number
  intensity: number
  age: number
  duration: number
  steady: boolean
}
interface Rocket { origin: V3; pos: V3; dir: V3; born: number; hitAt: number; hit: RayHit | null; trail: V3[] }
type ImpactParticle = 'spark' | 'flesh' | 'dust'
interface Spark { pos: V3; vel: V3; born: number; life: number; color: V3; kind: ImpactParticle }
interface Flash { at: V3; born: number; life: number; radius: number; color: Vec3 }
interface Cable { a: CableAnchor; b: CableAnchor; id: number; rest: number; winch: number }

// ── The tools ───────────────────────────────────────────────────────────────

export async function createCombatTools(
  device: GPUDevice | null,
  format: GPUTextureFormat,
  callbacks: CombatToolCallbacks = {},
  options: CombatToolsOptions = {},
): Promise<CombatTools> {
  const cb = callbacks
  const audio = cb.combatAudio ?? null
  const renderer = device ? await createCombatRenderer(device, format) : null

  let melee: MeleeWasm | null = null
  if (cb.melee) melee = cb.melee instanceof MeleeWasm ? cb.melee : new MeleeWasm(cb.melee)
  const groundMode: MeleeGround = cb.meleeGround ?? 'world'

  let tool: ToolName | null = null
  let now = 0
  let eye: V3 = [0, 0, 0]
  let aim: V3 = [0, 0, -1]

  // Saber
  const saberColor: V3 = [...(options.saberColor ?? [0.18, 0.72, 1.0])] as V3
  let saberId = 0
  let saberIgnited = false
  let saberExt = 0
  let saberTip = 0
  let swingAt = -1
  let swingSide = 1
  let lastBlade: { emitter: V3; tip: V3; radius: number } | null = null
  let lastBladeDir: V3 | null = null
  let carvedCount = 0
  let clashes = 0
  let lastClashFx = -1
  let glow: Float32Array = new Float32Array(0)
  let lastTipPos: V3 | null = null
  let lastFireTool: ToolName | null = null
  let lastFireAt = -1e9

  // Ranged & tactical firearms (#863, #1566)
  const tracers: Tracer[] = []
  const muzzleLights: MuzzleBounceLight[] = []
  const rockets: Rocket[] = []
  const sparks: Spark[] = []
  const flashes: Flash[] = []
  let shots = 0, ricochets = 0, rocketsFired = 0, blasts = 0
  let lastRocketAt = -Infinity
  let lastFullBounceAt = -Infinity
  let reducedFlash = false
  let laserHeld = false
  let laserSegs: { a: V3; b: V3 }[] = []
  let laserReflections = 0
  let lastLaserSpark = -1
  const opticsWakesScratch: CombatHeatWake[] = []
  const opticsWakePool: { a: V3; b: V3; radius: number; strength: number }[] = Array.from({ length: 8 }, () => ({
    a: [0, 0, 0], b: [0, 0, 0], radius: 0, strength: 0,
  }))
  const opticsBarrelPosScratch: V3 = [0, 0, 0]
  const opticsBarrelDirScratch: V3 = [0, 0, -1]
  const opticsDirScratch: V3 = [0, 0, -1]
  const opticsFeedScratch: {
    barrelHeat: number
    barrelPos: V3 | null
    barrelDir: V3 | null
    wakes: CombatHeatWake[]
    reticle: CombatReticleTarget | null
    adsActive: boolean
    reducedFlash: boolean
  } = { barrelHeat: 0, barrelPos: null, barrelDir: null, wakes: opticsWakesScratch, reticle: null, adsActive: false, reducedFlash: false }
  let cachedReticle: CombatReticleTarget | null = null
  const cachedReticleScratch: {
    origin: V3; pos: V3; normal: V3; dir: V3; dist: number; spreadRad: number; onHostile: boolean
  } = { origin: [0, 0, 0], pos: [0, 0, 0], normal: [0, 1, 0], dir: [0, 0, -1], dist: 0, spreadRad: 0, onHostile: false }
  const cachedReticleEye: V3 = [NaN, NaN, NaN]
  const cachedReticleDir: V3 = [0, 0, -1]
  let cachedReticleAt = -1

  interface FirearmRuntime {
    mag: number
    reserve: number
    reloading: boolean
    reloadTimer: number
    boltTimer: number
    pendingBoltZoom: ZoomStage
    cooldown: number
    recoilIndex: number
    recoilPitchDeg: number
    recoilYawDeg: number
    recoilHoldTimer: number
    fireInaccuracyRad: number
    barrelHeat: number
    zoomStage: ZoomStage
    lastDryFireAt: number
  }
  const makeFirearmRuntime = (spec: WeaponDef): FirearmRuntime => ({
    mag: spec.magSize,
    reserve: Infinity, // Infinite reserve for now; no ammo pickup/resupply exists yet.
    reloading: false,
    reloadTimer: 0,
    boltTimer: 0,
    pendingBoltZoom: 0,
    cooldown: 0,
    recoilIndex: 0,
    recoilPitchDeg: 0,
    recoilYawDeg: 0,
    recoilHoldTimer: 0,
    fireInaccuracyRad: 0,
    barrelHeat: 0,
    zoomStage: 0,
    lastDryFireAt: -1e9,
  })
  const firearms = new Map<FirearmId, FirearmRuntime>()
  const firearmStateOf = (id: FirearmId): FirearmRuntime => {
    let st = firearms.get(id)
    if (!st) {
      st = makeFirearmRuntime(WEAPONS[id])
      firearms.set(id, st)
    }
    return st
  }
  for (const fid of FIREARM_IDS) firearmStateOf(fid)

  const movement = { speed: 0, airborne: false, crouching: false }
  let triggerHeld = false
  // The physical hold owns zoom input even when a reload temporarily lowers the view.
  let aimHeld = false
  let closeShoulder = false
  const activeFirearm = () => {
    const fid = firearmIdOf(tool)
    return fid ? firearmStateOf(fid) : null
  }
  let semiFired = false
  const spreadEnabled = options.spreadEnabled !== false
  let rngState = ((options.seed ?? 0x5eeda11) >>> 0) || 1
  const nextRand = (): number => {
    // Deterministic 32-bit xorshift PRNG for reproducible spread sampling.
    let x = rngState
    x ^= (x << 13) >>> 0
    x ^= x >>> 17
    x ^= (x << 5) >>> 0
    rngState = x >>> 0
    return (rngState >>> 8) / 16777216
  }

  // Grapple
  const cables: Cable[] = []
  let pending: CableAnchor | null = null
  let refused = 0
  let reelSpeed = 0

  // Tennis (lazily loads sports-court.ts only when enabled and a sports WASM core is supplied; folded out of v1 browser bundles)
  const sportsMod = (globalThis as { VW_SPORTS?: boolean }).VW_SPORTS !== false && cb.sports ? await import('./sports-court.ts') : null
  let court: TennisCourtController | null = null
  const ballTrail: V3[] = []
  let visualRacket: { start: V3; end: V3; backswing: V3; normal: V3; up: V3; born: number; life: number; awaitingHit: boolean } | null = null
  let tennisHits = 0, tennisBounces = 0
  let tickAcc = 0
  let farReturnAt = -1

  const sparksOf = (at: Vec3, dir: Vec3, count: number, color: Vec3, speed = 60, kind: ImpactParticle = 'spark') => {
    if (kind === 'spark') cb.emitSparks?.(at, dir, count, color)
    const n = Math.min(count, 24)
    for (let i = 0; i < n; i++) {
      const r: V3 = [Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1]
      const v = unit(add(mul(unit(dir, [0, 1, 0]), 1.2), r))
      sparks.push({ pos: [at[0], at[1], at[2]], vel: mul(v, speed * (0.4 + Math.random())), born: now, life: 0.18 + Math.random() * 0.25, color: [color[0], color[1], color[2]], kind })
    }
    if (sparks.length > 512) sparks.splice(0, sparks.length - 512)
  }

  const holder = (): WeaponHolder | null => cb.holder?.() ?? null
  const worldFromHand = (h: WeaponHolder, local: Vec3): V3 => [
    h.handPos[0] + h.handRight[0] * local[0] + h.handUp[0] * local[1] + h.handBack[0] * local[2],
    h.handPos[1] + h.handRight[1] * local[0] + h.handUp[1] * local[1] + h.handBack[1] * local[2],
    h.handPos[2] + h.handRight[2] * local[0] + h.handUp[2] * local[1] + h.handBack[2] * local[2],
  ]
  const handFwd = (h: WeaponHolder): V3 => unit([-h.handUp[0], -h.handUp[1], -h.handUp[2]])
  /** Resolves the crosshair aim point along `(from, d)`, skipping any hit behind a third-person character. */
  const resolveAim = (from: Vec3, d: V3, maxDist: number, h: WeaponHolder | null, raycast = cb.raycast): { target: V3; hit: RayHit | null } => {
    let hit = raycast?.(from, d, maxDist) ?? null
    if (h && hit) {
      const minAhead = Math.max(0, dot(sub(h.handPos, from), d) + 2)
      if (hit.dist < minAhead && minAhead < maxDist) {
        const start = add(from, mul(d, minAhead))
        hit = raycast?.(start, d, maxDist - minAhead) ?? null
      }
    }
    return { target: hit ? [...hit.pos] as V3 : add(from, mul(d, maxDist)), hit }
  }

  // ── Saber ──
  const ensureSaber = () => {
    if (saberId || !melee) return
    const h = holder()
    const gAt = h ? h.feet : eye
    melee.setGround(groundMode, cb.groundAt ? cb.groundAt(gAt[0], gAt[2]) : 0)
    const { pos, rot } = saberPose()
    saberId = melee.spawn('lightsaber', pos, rot)
    if (saberId) melee.setColor(saberId, saberColor)
  }
  const dropSaber = () => {
    if (saberId && melee) melee.remove(saberId)
    saberId = 0
    if (saberIgnited) audio?.saberRetract?.({ at: holder()?.handPos ?? eye })
    saberIgnited = false
    saberExt = 0
    lastBlade = null
    lastBladeDir = null
    lastTipPos = null
  }

  const viewSaberPose = (at: Vec3, dir: Vec3, time: number) => {
    const { fwd, right, up } = eyeFrame(dir)
    const s = swingSide
    const ready = unit(add(add(mul(up, 0.85), mul(fwd, 0.45)), mul(right, 0.25 * s)))
    let bladeDir = ready
    let edge = fwd
    let hand = add(add(add(at, mul(fwd, 4)), mul(right, 2.4 * s)), mul(up, -3))
    if (swingAt >= 0) {
      const t = time - swingAt
      // Ready (high, one side) → along the aim → low on the other side, then back to ready.
      const from = unit(add(add(mul(up, 0.75), mul(right, 0.6 * s)), mul(fwd, 0.3)))
      const mid = unit(add(fwd, mul(up, -0.08)))
      const to = unit(add(add(mul(up, -0.55), mul(right, -0.7 * s)), mul(fwd, 0.45)))
      let p: number
      let a: V3, b: V3, c: V3
      if (t < SWING_TIME) {
        p = t / SWING_TIME
        p = p * p * (3 - 2 * p)
        a = from; b = mid; c = to
      } else {
        p = clamp((t - SWING_TIME) / RECOVER_TIME, 0, 1)
        a = to; b = unit(add(to, ready)); c = ready
      }
      // A quadratic arc through the middle direction, kept unit.
      const q1 = lerp(a, b, p), q2 = lerp(b, c, p)
      bladeDir = unit(lerp(q1, q2, p))
      const ahead = unit(lerp(lerp(a, b, Math.min(1, p + 0.05)), lerp(b, c, Math.min(1, p + 0.05)), Math.min(1, p + 0.05)))
      edge = len(sub(ahead, bladeDir)) > 1e-4 ? unit(sub(ahead, bladeDir)) : fwd
      hand = add(add(add(at, mul(fwd, 4.5)), mul(right, (t < SWING_TIME ? 1.6 - 3.2 * p : -1.6 + 4 * p) * s)), mul(up, -2.4))
    }
    return { pos: hand, rot: quatFromYZ(bladeDir, edge), bladeDir }
  }

  /** The physical grip transform, using either the animated hand or the eye-relative swing. */
  const saberPose = (): { pos: V3; rot: Q; bladeDir: V3 } => {
    const h = holder()
    let pose
    if (h) {
      const bladeDir = handFwd(h)
      const delta = lastBladeDir ? sub(bladeDir, lastBladeDir) : [0, 0, 0] as V3
      const edge = len(delta) > 1e-4 ? unit(delta) : mul(h.handRight, -swingSide)
      pose = { pos: worldFromHand(h, SABER_GRIP_LOCAL), rot: quatFromYZ(bladeDir, edge), bladeDir }
    } else {
      pose = viewSaberPose(eye, aim, now)
    }
    if (swingAt >= 0 && now - swingAt >= SWING_TIME + RECOVER_TIME) {
      swingAt = -1
      swingSide = -swingSide
    }
    lastBladeDir = pose.bladeDir
    return pose
  }

  const handleMelee = (events: MeleeEvent[]) => {
    for (const e of events) {
      switch (e.type) {
        case 'kerf':
          carvedCount += e.cells.length / 3
          if (e.cells.length) cb.carveCells?.(e.cells)
          sparksOf(e.point, e.normal, 6, add(mul(saberColor, 0.4), HOT), 40)
          break
        case 'crush': {
          const cell = new Int32Array(e.cell)
          cb.carveCells?.(cell)
          break
        }
        case 'plasma-clash':
          clashes++
          // Locked blades clash every substep: the crackle and flare come at most every 90 ms.
          if (now - lastClashFx < 0.09) break
          lastClashFx = now
          audio?.saberClash?.({ at: e.pos, impulse: e.intensity, force: clamp(e.intensity, 0.2, 1) })
          sparksOf(e.pos, [0, 1, 0], 18, [1, 0.95, 0.8], 90)
          flashes.push({ at: e.pos, born: now, life: 0.12, radius: 2.5, color: mul(add(saberColor, [1, 1, 1]), 2) })
          break
        case 'parry':
          clashes++
          audio?.parryClash?.({ at: e.pos, impulse: e.impulse })
          sparksOf(e.pos, e.normal, Math.max(6, e.sparks), [1, 0.8, 0.45], 80)
          break
        case 'blunt':
          audio?.bluntHit?.({ at: e.pos, force: clamp(e.impulse / 400, 0.1, 1) })
          break
        case 'ignite':
          cb.igniteCell?.(e.cell)
          break
        default:
          break
      }
    }
  }

  const updateSaber = (dt: number) => {
    if (tool !== 'saber') return
    ensureSaber()
    const h = holder()
    const { pos, rot, bladeDir } = saberPose()
    if (melee && saberId) {
      if (groundMode === 'plane' && cb.groundAt) melee.setGround('plane', cb.groundAt(pos[0], pos[2]))
      // A teleport, a ride or a tool put away and taken up again elsewhere: the weapon is put back in the
      // hand rather than flung across the world through whatever lies between.
      const was = melee.pose(saberId)
      if (!was || len(sub(was.pos, pos)) > RESPAWN_GAP) {
        melee.remove(saberId)
        saberId = melee.spawn('lightsaber', pos, rot)
        if (!saberId) return
        melee.setColor(saberId, saberColor)
        if (saberIgnited) melee.ignite(saberId, true)
      }
      const events = melee.driveHand(saberId, pos, rot, dt)
      if (events === null) {
        saberId = 0
        return
      }
      handleMelee(events)
      const pose = melee.pose(saberId)
      const blade = melee.blade(saberId)
      glow = melee.glow()
      if (pose) {
        saberExt = pose.extension
        saberTip = pose.tipSpeed
      }
      if (blade && blade.lit) {
        if (h) {
          // Lock the visual blade base to the character's hilt emitter (no air gap when sprinting or
          // slashing) while keeping physical tip direction and extension from the melee solver.
          const hiltEmitter = worldFromHand(h, WEAPON_MESHES.saber.muzzle)
          const physLen = len(sub(blade.tip, blade.emitter))
          const toPhysTip = sub(blade.tip, hiltEmitter)
          const visualTip = len(toPhysTip) > 0.5
            ? add(hiltEmitter, mul(unit(toPhysTip), physLen))
            : add(hiltEmitter, mul(bladeDir, physLen))
          lastBlade = { emitter: hiltEmitter, tip: visualTip, radius: blade.radius }
        } else if (cb.viewWeaponMesh?.()) {
          const emitter = add(pos, mul(bladeDir, 0.5))
          lastBlade = { emitter, tip: add(emitter, mul(bladeDir, len(sub(blade.tip, blade.emitter)))), radius: blade.radius }
        } else {
          lastBlade = { emitter: blade.emitter, tip: blade.tip, radius: blade.radius }
        }
      } else {
        lastBlade = null
      }
      if (blade && blade.lit && saberTip > 20 && cb.carveCapsule) cb.carveCapsule(blade.emitter, blade.tip, blade.radius)
    } else {
      // No core: the blade is drawn where the hand holds it, and touches nothing.
      const target = saberIgnited ? 1 : 0
      saberExt = target > saberExt ? Math.min(1, saberExt + 4 * dt) : Math.max(0, saberExt - 4 * dt)
      const emitter = h ? worldFromHand(h, WEAPON_MESHES.saber.muzzle) : add(pos, mul(bladeDir, 0.5))
      const tip = add(emitter, mul(bladeDir, 10 * saberExt))
      saberTip = lastTipPos && dt > 0 ? len(sub(tip, lastTipPos)) / dt : 0
      lastTipPos = tip
      lastBlade = saberExt > 0.05 ? { emitter, tip, radius: 0.32 } : null
    }
    if (saberIgnited) audio?.saberUpdate?.(saberTip / 10, 0, false, pos)
  }

  // ── Ranged & Tactical Firearms (#863) ──
  const muzzleOf = (from: Vec3, dir: Vec3, kind: ToolName, h: WeaponHolder | null = holder()): V3 => {
    if (h) return worldFromHand(h, WEAPON_MESHES[kind].muzzle)
    const { fwd, right, up } = eyeFrame(dir)
    return add(add(add(from, mul(fwd, 2.5)), mul(right, 1.2)), mul(up, -1.0))
  }

  const resetFirearmRecoil = (st: FirearmRuntime) => {
    st.recoilIndex = 0
    st.recoilPitchDeg = 0
    st.recoilYawDeg = 0
    st.recoilHoldTimer = 0
    st.fireInaccuracyRad = 0
  }

  const telemetryOf = (activeTool: ToolName | null): WeaponTelemetry | null => {
    const fid = firearmIdOf(activeTool)
    if (!fid) return null
    const spec = WEAPONS[fid]
    const st = firearmStateOf(fid)
    const hasScope = spec.zoomFactors.length > 1
    const zoomStage: ZoomStage = hasScope && !st.reloading ? st.zoomStage : 0
    const zoomFactor = spec.zoomFactors[zoomStage] ?? 1
    const inacc = computeWeaponInaccuracy(spec, {
      moveSpeed: movement.speed,
      airborne: movement.airborne,
      crouching: movement.crouching,
      scoped: zoomStage > 0,
      fireInaccuracyRad: st.fireInaccuracyRad,
    })
    const reloadProgress = st.reloading && spec.reloadSec > 0
      ? clamp(1 - st.reloadTimer / spec.reloadSec, 0, 1)
      : 0
    const boltProgress = st.boltTimer > 0 && spec.boltSec > 0
      ? clamp(1 - st.boltTimer / spec.boltSec, 0, 1)
      : 0
    return {
      weaponName: spec.name,
      weaponId: fid,
      active: true,
      spreadRad: inacc.spreadRad,
      moveSpeed: movement.speed,
      accurateThreshold: inacc.accurateThreshold,
      maxMoveSpeed: inacc.maxMoveSpeed,
      accurate: inacc.accurate,
      recoilDeg: [st.recoilPitchDeg, st.recoilYawDeg],
      recoilPitchDeg: st.recoilPitchDeg * spec.viewKickScale,
      recoilYawDeg: st.recoilYawDeg * spec.viewKickScale,
      recoilIndex: Math.round(st.recoilIndex),
      mag: st.mag,
      magSize: spec.magSize,
      reserve: st.reserve,
      reloading: st.reloading,
      reloadProgress,
      boltProgress,
      hasScope,
      zoomStage,
      zoomFactor,
    }
  }

  const startReload = (): boolean => {
    const fid = firearmIdOf(tool)
    if (!fid) return false
    const spec = WEAPONS[fid]
    const st = firearmStateOf(fid)
    if (st.reloading || st.mag >= spec.magSize || st.reserve <= 0) return false
    st.reloading = true
    st.reloadTimer = spec.reloadSec
    st.boltTimer = 0
    st.pendingBoltZoom = 0
    if (!aimHeld) { st.zoomStage = 0; closeShoulder = false }
    const muzzle = muzzleOf(eye, aim, tool ?? fid)
    audio?.reload?.({ at: muzzle, weapon: fid })
    return true
  }

  // A held scope stays up through recovery. Only the touch tap cycle puts it away temporarily.
  const setScope = (st: FirearmRuntime, stage: ZoomStage) => {
    st.pendingBoltZoom = 0
    if (st.zoomStage !== stage) {
      st.zoomStage = stage
      audio?.awpZoom?.({ stage })
    }
  }
  const setAim = (held: boolean): boolean => {
    const fid = firearmIdOf(tool)
    if (!fid && tool !== 'rocket' && tool !== 'laser') return false
    aimHeld = held
    closeShoulder = false
    if (fid && WEAPONS[fid].zoomFactors.length > 1) setScope(firearmStateOf(fid), held ? 1 : 0)
    return true
  }
  const zoomBy = (direction: 1 | -1): boolean => {
    if (!aimHeld) return false
    const fid = firearmIdOf(tool)
    if (fid && WEAPONS[fid].zoomFactors.length > 1) {
      setScope(firearmStateOf(fid), direction > 0 ? 2 : 1)
    } else {
      closeShoulder = direction > 0
    }
    return true
  }
  // Touch has a single Aim key, so retain its tap cycle.
  const cycleZoom = (): ZoomStage => {
    const fid = firearmIdOf(tool)
    if (!fid || WEAPONS[fid].zoomFactors.length <= 1) return 0
    const st = firearmStateOf(fid)
    if (st.reloading || st.boltTimer > 0) return st.zoomStage
    const next = ((st.zoomStage + 1) % WEAPONS[fid].zoomFactors.length) as ZoomStage
    aimHeld = false
    setScope(st, next)
    return st.zoomStage
  }

  const fireFirearm = (fid: FirearmId, from: Vec3, dir: Vec3, directCall = false, cadenceRem = 0): boolean => {
    const spec = WEAPONS[fid]
    const st = firearmStateOf(fid)
    const activeKind: ToolName = tool === 'rifle' && fid === 'ak47' ? 'rifle' : fid
    const d = unit(dir)
    const h = holder()
    const muzzle = muzzleOf(from, d, activeKind, h)

    if (!directCall) {
      if (st.reloading || st.boltTimer > 0 || st.cooldown > 0) return false
      if (st.mag <= 0) {
        if (now - st.lastDryFireAt >= 0.2) {
          st.lastDryFireAt = now
          audio?.dryFire?.({ at: muzzle })
        }
        return false
      }
    } else if (st.mag <= 0) {
      // Direct `fireRifle` helper still clicks dry when mag is empty.
      if (now - st.lastDryFireAt >= 0.2) {
        st.lastDryFireAt = now
        audio?.dryFire?.({ at: muzzle })
      }
      return false
    }

    const scoped = spec.zoomFactors.length > 1 && st.zoomStage > 0
    const inacc = computeWeaponInaccuracy(spec, {
      moveSpeed: movement.speed,
      airborne: movement.airborne,
      crouching: movement.crouching,
      scoped,
      fireInaccuracyRad: st.fireInaccuracyRad,
    })

    let spreadPitchDeg = 0
    let spreadYawDeg = 0
    if (spreadEnabled && inacc.spreadRad > 0) {
      const r = Math.sqrt(nextRand()) * inacc.spreadRad * (180 / Math.PI)
      const theta = nextRand() * Math.PI * 2
      spreadYawDeg = Math.cos(theta) * r
      spreadPitchDeg = Math.sin(theta) * r
    }

    const shotIdx = Math.min(spec.sprayPattern.length - 1, Math.max(0, Math.round(st.recoilIndex)))
    const shotPitchDeg = st.recoilPitchDeg + spreadPitchDeg
    const shotYawDeg = st.recoilYawDeg + spreadYawDeg
    const aimOffsetDir = applyAngularOffset(d, shotPitchDeg, shotYawDeg)

    shots++
    st.mag = Math.max(0, st.mag - 1)
    lastFireTool = activeKind
    lastFireAt = now

    // Sight picks a direction. Only the barrel ray can confirm a hit. If a wall intersects the
    // barrel, start the round on the near side so it cannot skip the cover or hit its far side.
    const raycast = cb.firearmRaycast ?? cb.raycast
    const sight = resolveAim(from, aimOffsetDir, spec.range, h, raycast)
    const grip = h?.handPos ?? from
    const barrel = sub(muzzle, grip)
    const barrelLength = len(barrel)
    const barrelDir = unit(barrel, aimOffsetDir)
    const obstruction = raycast?.(grip, barrelDir, barrelLength) ?? null
    const blocked = obstruction !== null && obstruction.dist <= barrelLength
    const origin = blocked ? grip : muzzle
    const toSight = sub(sight.target, muzzle)
    const converges = (sight.hit || h) && dot(toSight, aimOffsetDir) > 0
    const shotDir = blocked ? barrelDir : converges ? unit(toSight, aimOffsetDir) : aimOffsetDir
    const shotReach = spec.range
    const muzzleHit = blocked ? obstruction : (raycast?.(origin, shotDir, shotReach) ?? null)
    const end = muzzleHit?.pos ?? add(origin, mul(shotDir, shotReach))

    cb.ballisticsFire?.(spec.ballisticCaliber, origin, shotDir, muzzleHit)
    if (activeKind === 'rifle') {
      audio?.bulletCrack?.({ at: origin, speed: spec.muzzleSpeed / 10 })
      audio?.ak47?.({ at: origin, crack: false })
    } else {
      audio?.[spec.soundCue]?.({ at: origin })
    }
    const flashGain = reducedFlash ? 0.32 : 1.0
    flashes.push({
      at: [...origin],
      born: now,
      life: reducedFlash ? 0.032 : 0.045,
      radius: spec.flashRadius * (reducedFlash ? 0.72 : 1.0),
      color: mul(spec.flashColor, flashGain),
    })
    // Time-enveloped dynamic muzzle-flash bounce light illuminating nearby walls and the shooter (#1566).
    // Bounded for WCAG 2.3.1 / epilepsy safety:
    //   - Single shots spaced >= 0.34 s emit a punchy ~2-frame (36 ms) bounce light.
    //   - Rapid auto-fire within 0.34 s smoothly sustains ONE continuous low-ripple steady glow (zero > 3 Hz flashing).
    //   - Completely disabled under reducedFlash.
    if (!reducedFlash) {
      const rapid = now - lastFullBounceAt < MUZZLE_FLASH_MIN_INTERVAL_SEC
      if (!rapid) lastFullBounceAt = now
      const calScale = spec.impactCaliber >= 2 ? 1.35 : spec.impactCaliber === 0 ? 0.78 : 1.0
      const bouncePos = add(origin, mul(shotDir, 3.2))
      const colR = spec.flashColor[0] * 1.45
      const colG = spec.flashColor[1] * 1.25
      const colB = spec.flashColor[2] * 0.95
      const bounceRange = 46 + spec.impactCaliber * 12
      if (rapid && muzzleLights.length > 0) {
        // Hold ONE continuous low-ripple glow instead of discrete 10 Hz pulses.
        const existing = muzzleLights[muzzleLights.length - 1]
        existing.pos[0] = bouncePos[0]; existing.pos[1] = bouncePos[1]; existing.pos[2] = bouncePos[2]
        existing.color[0] = colR; existing.color[1] = colG; existing.color[2] = colB
        existing.range = bounceRange
        existing.intensity = 0.34 * calScale
        existing.age = 0
        existing.duration = MUZZLE_AUTO_HOLD_SEC
        existing.steady = true
      } else {
        if (muzzleLights.length >= 6) muzzleLights.shift()
        muzzleLights.push({
          pos: bouncePos,
          color: [colR, colG, colB],
          range: bounceRange,
          intensity: (rapid ? 0.34 : 1.0) * calScale,
          age: 0,
          duration: rapid ? MUZZLE_AUTO_HOLD_SEC : MUZZLE_BOUNCE_DURATION_SEC,
          steady: rapid,
        })
      }
    }
    // Sustained-fire barrel heat accumulation (cools exponentially in updateFirearms).
    const heatPerShot = spec.impactCaliber >= 2 ? 0.22 : spec.impactCaliber === 0 ? 0.085 : 0.115
    st.barrelHeat = clamp(st.barrelHeat + heatPerShot, 0, 1)
    const path = sub(end, origin)
    const flightSec = len(path) / spec.muzzleSpeed
    const wakeLife = flightSec + (spec.impactCaliber >= 2 ? 0.42 : 0.28)
    tracers.push({ a: [...origin], b: [...end], born: now, speed: spec.muzzleSpeed, life: flightSec + 0.12, wakeLife, ricochet: false, caliber: spec.impactCaliber })

    // Advance recoil table & bloom for the next shot.
    const nextIdx = Math.min(spec.sprayPattern.length - 1, shotIdx + 1)
    const [nextPitch, nextYaw] = sampleRecoilPattern(spec, nextIdx)
    st.recoilIndex = Math.min(spec.sprayPattern.length, shotIdx + 1)
    st.recoilPitchDeg = nextPitch
    st.recoilYawDeg = nextYaw
    st.fireInaccuracyRad = Math.min(spec.maxFireInaccuracyRad, st.fireInaccuracyRad + spec.fireInaccuracyRad)

    const cycle = 60 / spec.rpm
    st.cooldown = Math.max(0, Math.max(cycle, spec.boltSec) + cadenceRem)
    st.recoilHoldTimer = spec.fireMode === 'auto' ? cycle + 0.03 : Math.min(0.08, cycle * 0.4)

    if (spec.boltSec > 0) {
      st.boltTimer = spec.boltSec
      if (st.zoomStage > 0 && !aimHeld) {
        st.pendingBoltZoom = st.zoomStage
        st.zoomStage = 0
      }
      audio?.awpBolt?.({ at: muzzle, after: 0.28 })
    }

    if (!muzzleHit) return true
    const flesh = muzzleHit.npcSeed !== undefined
    const hard = muzzleHit.hard || muzzleHit.mirror || muzzleHit.material === MAT.GLASS
    const bits = spec.impactCaliber >= 2 ? 16 : 10
    if (flesh) {
      sparksOf(muzzleHit.pos, muzzleHit.normal, bits, [0.36, 0.035, 0.06], 36, 'flesh')
    } else if (hard) {
      sparksOf(muzzleHit.pos, muzzleHit.normal, bits, [1, 0.75, 0.4], 50)
    } else {
      const dust: V3 = muzzleHit.material === MAT.BRICK ? [0.60, 0.29, 0.18] : [0.58, 0.51, 0.42]
      sparksOf(muzzleHit.pos, muzzleHit.normal, bits, dust, 28, 'dust')
    }
    if (!flesh) {
      cb.emitImpactDust?.(muzzleHit.pos, muzzleHit.normal, muzzleHit.material, spec.impactCaliber)
    }
    audio?.bulletImpact?.(
      muzzleHit.material ?? (flesh ? 'flesh' : muzzleHit.car ? 'steel' : muzzleHit.mirror ? 'glass' : muzzleHit.hard ? 'steel' : 'concrete'),
      { at: muzzleHit.pos, dist: muzzleHit.dist, caliber: spec.impactCaliber },
    )
    const along = unit(path)
    const grazing = Math.abs(dot(along, muzzleHit.normal)) < 0.35
    if (muzzleHit.hard && grazing) {
      ricochets++
      const out = unit(add(reflect(along, muzzleHit.normal), mul(muzzleHit.normal, 0.08)))
      const again = cb.raycast?.(add(muzzleHit.pos, mul(muzzleHit.normal, 0.2)), out, 600) ?? null
      const rEnd = again ? [...again.pos] as V3 : add(muzzleHit.pos, mul(out, 600))
      const rSpeed = spec.muzzleSpeed * 0.7
      const rFlight = len(sub(rEnd, muzzleHit.pos)) / rSpeed
      tracers.push({ a: [...muzzleHit.pos] as V3, b: rEnd, born: now + flightSec, speed: rSpeed, life: rFlight + 0.11, wakeLife: rFlight + 0.24, ricochet: true, caliber: spec.impactCaliber })
      audio?.ricochet?.({ at: muzzleHit.pos })
    }
    return true
  }

  const fireRifle = (from: Vec3, dir: Vec3) => {
    const fid = firearmIdOf(tool) ?? 'ak47'
    fireFirearm(fid, from, dir, true)
  }

  const updateFirearms = (step: number) => {
    const activeFid = firearmIdOf(tool)
    for (const fid of FIREARM_IDS) {
      const spec = WEAPONS[fid]
      const st = firearmStateOf(fid)
      if (st.reloading) {
        st.reloadTimer -= step
        if (st.reloadTimer <= 0) {
          const need = Math.min(spec.magSize - st.mag, st.reserve)
          st.mag += need
          st.reserve -= need
          st.reloading = false
          st.reloadTimer = 0
        }
      }
      if (st.boltTimer > 0) {
        st.boltTimer = Math.max(0, st.boltTimer - step)
        if (st.boltTimer === 0 && st.pendingBoltZoom > 0) {
          if (fid === activeFid) st.zoomStage = st.pendingBoltZoom
          st.pendingBoltZoom = 0
        }
      }
      if (st.cooldown > 0) st.cooldown -= step
      if (st.barrelHeat > 0) {
        st.barrelHeat *= Math.exp(-step * 0.28)
        if (st.barrelHeat < 1e-3) st.barrelHeat = 0
      }
      if (st.recoilHoldTimer > 0) {
        st.recoilHoldTimer = Math.max(0, st.recoilHoldTimer - step)
        // Fire inaccuracy still recovers gently on semi-auto between shots while recoil index holds briefly.
        if (spec.fireMode !== 'auto') {
          const rec = movement.crouching && !movement.airborne ? spec.recoveryCrouchSec : spec.recoveryStandSec
          st.fireInaccuracyRad *= Math.exp(-step / rec)
          if (st.fireInaccuracyRad < 1e-5) st.fireInaccuracyRad = 0
        }
      } else {
        const rec = movement.crouching && !movement.airborne ? spec.recoveryCrouchSec : spec.recoveryStandSec
        const decay = Math.exp(-step / rec)
        st.recoilPitchDeg *= decay
        st.recoilYawDeg *= decay
        st.recoilIndex *= decay
        st.fireInaccuracyRad *= decay
        if (Math.abs(st.recoilPitchDeg) < 1e-3) st.recoilPitchDeg = 0
        if (Math.abs(st.recoilYawDeg) < 1e-3) st.recoilYawDeg = 0
        if (st.recoilIndex < 0.02) st.recoilIndex = 0
        if (st.fireInaccuracyRad < 1e-5) st.fireInaccuracyRad = 0
      }
    }
    if (activeFid && triggerHeld && tool !== 'rifle') {
      const spec = WEAPONS[activeFid]
      const st = firearmStateOf(activeFid)
      if (spec.fireMode === 'auto' && !st.reloading && st.boltTimer <= 0) {
        let guard = 0
        while (st.cooldown <= 0 && guard++ < 4) {
          const rem = Math.max(-0.05, st.cooldown)
          if (!fireFirearm(activeFid, eye, aim, false, rem)) break
        }
      }
    }
  }

  const fireRocket = (from: Vec3, dir: Vec3) => {
    if (now - lastRocketAt < ROCKET_COOLDOWN) return
    lastRocketAt = now
    const d = unit(dir)
    const h = holder()
    const muzzle = muzzleOf(from, d, 'rocket', h)
    rocketsFired++
    lastFireTool = 'rocket'
    lastFireAt = now
    const range = ROCKET_SPEED * ROCKET_FLIGHT
    const shotDir = h ? unit(sub(resolveAim(from, d, range, h).target, muzzle), d) : d
    const hit = cb.raycast?.(muzzle, shotDir, range) ?? null
    const hitAt = now + (hit ? hit.dist : range) / ROCKET_SPEED
    rockets.push({ origin: muzzle, pos: muzzle, dir: shotDir, born: now, hitAt, hit, trail: [muzzle] })
    audio?.rocketLaunch?.({ at: muzzle })
    flashes.push({ at: muzzle, born: now, life: 0.07, radius: 0.8, color: [3, 1.8, 0.6] })
  }

  const detonate = (r: Rocket, at: V3) => {
    blasts++
    cb.shockwaveBlast?.(at, ROCKET_RADIUS, ROCKET_PRESSURE, 24)
    if (r.hit) cb.onRocketHit?.(r.hit, r.dir)
    audio?.shockwaveBoom?.({ at, radius: ROCKET_RADIUS / 10, force: 1 })
    // A brief flash only: the fireball and smoke are the host's (shockwaveBlast and its puffs).
    flashes.push({ at, born: now, life: 0.18, radius: ROCKET_RADIUS * 0.3, color: [6, 3.4, 0.9] })
    sparksOf(at, r.hit ? r.hit.normal : [0, 1, 0], 24, [1, 0.6, 0.2], 140)
  }

  const traceLaser = (origin: V3, dir: V3): { a: V3; b: V3 }[] => {
    const segs: { a: V3; b: V3 }[] = []
    let o = origin, d = dir, left = LASER_RANGE
    for (let bounce = 0; bounce <= LASER_BOUNCES && left > 0.5; bounce++) {
      const hit = cb.raycast?.(o, d, left) ?? null
      if (!hit) {
        segs.push({ a: o, b: add(o, mul(d, left)) })
        break
      }
      const p: V3 = [...hit.pos] as V3
      segs.push({ a: o, b: p })
      left -= hit.dist
      if (!hit.mirror) break
      d = unit(reflect(d, hit.normal))
      o = add(p, mul(hit.normal, 0.05))
    }
    return segs
  }

  const fireLaser = (from: Vec3, dir: Vec3, dt: number) => {
    const d = unit(dir)
    const h = holder()
    const muzzle = muzzleOf(from, d, 'laser', h)
    const beamDir = h ? unit(sub(resolveAim(from, d, LASER_RANGE, h).target, muzzle), d) : d
    const told = cb.beamsFire?.(muzzle, beamDir, LASER_POWER, Math.max(dt, 1 / 240))
    const segs = Array.isArray(told) ? (told as readonly BeamSegment[]).map((s) => ({ a: [...s.a] as V3, b: [...s.b] as V3 })) : traceLaser(muzzle, beamDir)
    laserSegs = segs
    laserReflections = Math.max(0, segs.length - 1)
    const end = segs.length ? segs[segs.length - 1].b : muzzle
    audio?.laserSizzle?.({ active: true, at: end, heat: 0.7 })
    laserHeld = true
    if (now - lastLaserSpark > 0.05) {
      lastLaserSpark = now
      const back = unit(sub(segs.length ? segs[segs.length - 1].a : muzzle, end), [0, 1, 0])
      sparksOf(end, back, 3, [1, 0.5, 0.15], 30)
    }
  }

  const stopLaser = () => {
    if (laserHeld) {
      audio?.laserSizzle?.({ active: false })
      audio?.laserStop?.()
    }
    laserHeld = false
    laserSegs = []
  }

  // ── Grapple ──
  const grappleClick = (from: Vec3, dir: Vec3): 'anchored' | 'linked' | 'missed' | 'refused' => {
    const d = unit(dir)
    const h = holder()
    const { hit } = resolveAim(from, d, 600, h)
    if (!hit) return 'missed'
    lastFireTool = 'grapple'
    lastFireAt = now
    const anchor: CableAnchor = { pos: [...hit.pos] as V3, bodyId: hit.bodyId ?? 0 }
    if (!pending) {
      pending = anchor
      return 'anchored'
    }
    const a = pending
    pending = null
    const span = len(sub(anchor.pos, a.pos))
    if (span < 0.5 || (a.bodyId === anchor.bodyId && a.bodyId !== 0 && span < 1)) {
      refused++
      return 'refused'
    }
    const id = cb.jointsAddRope ? cb.jointsAddRope(a, anchor, span, 0) : 0
    if (!id) {
      // The solver did not make the cable: nothing is drawn as if it had.
      refused++
      return 'refused'
    }
    cables.push({ a, b: anchor, id, rest: span, winch: 0 })
    if (cables.length > CABLE_MAX) {
      const oldest = cables.shift()!
      cb.jointsRemove?.(oldest.id)
    }
    return 'linked'
  }

  let reelUntil = -1
  const reel = (amount: number) => {
    const c = cables[cables.length - 1]
    if (!c) return
    reelSpeed = clamp(amount, -1, 1) * WINCH_SPEED
    reelUntil = now + REEL_HOLD
    c.winch = reelSpeed
    cb.jointsSetWinch?.(c.id, reelSpeed)
  }

  // ── Tennis ──
  const cellScale = options.cellScale ?? 1
  let warnedFineScale = false
  let ballVisualPos: V3 | null = null
  const tennisSetup = (at: Vec3): boolean => {
    if (!cb.sports || !sportsMod) return false
    if (!Number.isFinite(cellScale) || cellScale !== 1) {
      if (!warnedFineScale) {
        warnedFineScale = true
        console.warn(`tennis: disabled under cellScale=${cellScale} (?fine=1/2); sports core assumes 10 cm cells`)
      }
      return false
    }
    const ground = cb.groundAt ? cb.groundAt(at[0], at[2]) : at[1]
    // The player stands on the near baseline facing +Z; the net is half a court ahead.
    const origin: V3 = [at[0], ground, at[2] + sportsMod.ITF_COURT.halfLength]
    const sound = audio?.tennisPop && audio.tennisBounce ? { tennisPop: audio.tennisPop.bind(audio), tennisBounce: audio.tennisBounce.bind(audio), tennisNet: audio.tennisNet?.bind(audio) } : null
    court = new sportsMod.TennisCourtController(cb.sports, { origin, surface: options.courtSurface ?? 'hard', cellScale, sound })
    court.resetMatch('near')
    ballTrail.length = 0
    ballVisualPos = null
    visualRacket = null
    farReturnAt = -1
    return true
  }

  const tennisClick = (from: Vec3, dir: Vec3): 'serve' | 'swing' | 'off' => {
    const h = holder()
    const bodyAt: Vec3 = h ? [h.feet[0], h.feet[1] + 10, h.feet[2]] : from
    const setupAt: Vec3 = h ? h.feet : [from[0], from[1] - 16, from[2]]
    if (!court && !tennisSetup(setupAt)) return 'off'
    lastFireTool = 'tennis'
    lastFireAt = now
    const c = court!
    const phase = c.phase
    if (phase === 'idle' || phase === 'point-over' || !c.ballId) {
      c.serve({ server: 'near' })
      ballTrail.length = 0
      const served = c.readBall()
      ballVisualPos = served ? [...served.pos] as V3 : null
      if (served) {
        const n = unit(served.vel, [0, 0, 1])
        const u = unit(sub([0, 1, 0], mul(n, n[1])), [0, 1, 0])
        visualRacket = {
          start: [...served.pos] as V3,
          end: add(served.pos, add(mul(n, 3.8), mul(u, 1.8))),
          backswing: sub(served.pos, add(mul(n, 2.5), mul(u, 1.5))),
          normal: n,
          up: u,
          born: now,
          life: 0.22,
          awaitingHit: false,
        }
      }
      return 'serve'
    }
    const ball = c.readBall()
    const d = unit(dir)
    if (!ball || len(sub(ball.pos, bodyAt)) >= 30) {
      const at = add(bodyAt, mul(d, 8))
      const n: V3 = [0, 0, 1]
      const u: V3 = [0, 1, 0]
      visualRacket = {
        start: at,
        end: add(at, [0, 1.2, 2.5]),
        backswing: sub(at, [0, 0.8, 2.5]),
        normal: n,
        up: u,
        born: now,
        life: 0.2,
        awaitingHit: false,
      }
      c.swingRacket('near', sportsMod!.racketPoseFromNormal(sub(at, [0, 0, 0.04]), n), sportsMod!.racketPoseFromNormal(add(at, [0, 0, 0.04]), n))
      return 'swing'
    }

    // Assisted swing: solve the desired outgoing velocity and topspin directly under Cross/Stepanek
    // drag and Magnus lift (matching sports.rs's 480 Hz aero step) with net clearance checked against
    // the exact top-tape capsule and mesh slab from any near-side position, then apply deterministically
    // in the core via `hitBall` so the hit sits in the rollback input history. The racket animation
    // starts at the ball on the hit tick and sweeps through follow-through without pushing the ball.
    const { BALL_RADIUS_CELLS, ITF_COURT } = sportsMod!
    const o = c.origin
    const halfW = c.activeHalfWidth
    const halfL = ITF_COURT.halfLength
    const centre: V3 = [ball.pos[0], ball.pos[1], ball.pos[2]]
    const x0 = centre[0] - o[0]
    const y0 = Math.max(BALL_RADIUS_CELLS + 1e-3, centre[1] - o[1])
    const z0 = centre[2] - o[2]

    const AERO_K = (0.5 * 1.225 * 0.001 * Math.PI * BALL_RADIUS_CELLS * BALL_RADIUS_CELLS) / 0.057
    const SPIN_DECAY = 0.0005
    const SUBSTEP_DT = 1 / 480
    const COARSE_DT = 1 / 40
    const TAPE_R = ITF_COURT.netTapeRadius + BALL_RADIUS_CELLS
    const MESH_R = ITF_COURT.netMeshHalfThick + BALL_RADIUS_CELLS
    const NET_HALF_SPAN = ITF_COURT.netHalfSpan
    const NET_SPAN_TAPE = NET_HALF_SPAN + TAPE_R
    const NET_SPAN_MESH = NET_HALF_SPAN + BALL_RADIUS_CELLS
    const NET_CENTER_H = ITF_COURT.netCenterHeight
    const NET_SLOPE = (ITF_COURT.netPostHeight - NET_CENTER_H) / NET_HALF_SPAN
    const TOPSPIN_BASE = 220
    const VH_MIN = 0.2
    const netTopAt = (x: number) => {
      const ax = x < 0 ? -x : x
      return NET_CENTER_H + NET_SLOPE * (ax < NET_HALF_SPAN ? ax : NET_HALF_SPAN)
    }

    // Exact signed clearance of segment (xA, yA, zA) -> (xB, yB, zB) against core's net geometry:
    // top tape capsule (radius TAPE_R at z=0, y=netTopAt(x)) and mesh slab (|z|<=MESH_R, y<=netTopAt(x)).
    const segNetClear = (xA: number, yA: number, zA: number, xB: number, yB: number, zB: number): number => {
      let cMin = Infinity
      const dx = xB - xA
      const dy = yB - yA
      const dz = zB - zA
      const tZ0 = dz > 1e-9 ? clamp(-zA / dz, 0, 1) : 0
      const xAtZ0 = xA + dx * tZ0
      if (Math.abs(xAtZ0) <= NET_SPAN_TAPE || Math.abs(xA) <= NET_SPAN_TAPE || Math.abs(xB) <= NET_SPAN_TAPE) {
        const yTape0 = netTopAt(xAtZ0)
        // Closest point on segment (zA, yA)->(zB, yB) to tape center (0, yTape0).
        const d2 = dz * dz + dy * dy
        const tTape = d2 > 1e-12 ? clamp((-zA * dz + (yTape0 - yA) * dy) / d2, 0, 1) : 0
        const cx = xA + dx * tTape
        if (Math.abs(cx) <= NET_SPAN_TAPE) {
          const cz = zA + dz * tTape
          const cy = yA + dy * tTape
          const cTape = Math.sqrt(cz * cz + (cy - netTopAt(cx)) * (cy - netTopAt(cx))) - TAPE_R
          if (cTape < cMin) cMin = cTape
        }
        // Crossing z = 0 must pass OVER the tape, never underneath.
        if (zA <= 0 && zB >= 0 && Math.abs(xAtZ0) <= NET_SPAN_TAPE) {
          const yAtZ0 = yA + dy * tZ0
          const cCenter = yAtZ0 - (yTape0 + TAPE_R)
          if (cCenter < cMin) cMin = cCenter
        }
        // Net mesh slab (|z| <= MESH_R, y <= yTape).
        if (zB >= -MESH_R && zA <= MESH_R) {
          if (zA <= -MESH_R) {
            const fM = dz > 1e-9 ? (-MESH_R - zA) / dz : 0
            const xm = xA + dx * fM
            if (Math.abs(xm) <= NET_SPAN_MESH) {
              const ym = yA + dy * fM
              const yT = netTopAt(xm)
              if (ym <= yT) {
                const cMesh = ym - yT
                if (cMesh < cMin) cMin = cMesh
              }
            }
          } else if (Math.abs(xA) <= NET_SPAN_MESH) {
            const yT = netTopAt(xA)
            if (yA <= yT) {
              const cMesh = yA - yT
              if (cMesh < cMin) cMin = cMesh
            }
          }
          if (zB >= -MESH_R && zB <= MESH_R && Math.abs(xB) <= NET_SPAN_MESH) {
            const yT = netTopAt(xB)
            if (yB <= yT) {
              const cMesh = yB - yT
              if (cMesh < cMin) cMin = cMesh
            }
          }
        }
      }
      return cMin
    }

    // Allocation-free trace output registers.
    let trLandS = 0, trLandX = 0, trLandZ = 0, trErr = 0, trNetClear = Infinity, trHitNet = false, trHitNetRising = false

    const traceArc = (
      ux: number,
      uz: number,
      dist: number,
      vHoriz: number,
      vyInit: number,
      wTopInit: number,
      dt = SUBSTEP_DT,
      stopAtNet = false,
      abortNetBelow = -Infinity,
      stopAtOvershoot = false,
    ): void => {
      let s = 0, y = y0, vs = vHoriz, vy = vyInit, w = wTopInit
      const crossesNet = z0 < 0 && uz > 1e-4
      const zFront = -TAPE_R
      const zBack = TAPE_R
      let minNetClear = Infinity
      let reachedNet = !crossesNet
      trHitNet = false
      trHitNetRising = false
      const maxSteps = Math.ceil(5 / dt)
      for (let step = 0; step < maxSteps; step++) {
        const speed = Math.sqrt(vs * vs + vy * vy)
        if (speed > 1e-4) {
          const wAbs = w < 0 ? -w : w
          let cd = 0.55, cl = 0
          if (wAbs > 1e-5) {
            const sr = (BALL_RADIUS_CELLS * wAbs) / speed
            w = w / (1 + SPIN_DECAY * speed * dt)
            cd = 0.55 + (0.35 * sr) / (1 + sr)
            if (sr > 1e-4) cl = 1 / (2.02 + 0.98 / sr)
          }
          const drag = 1 / (1 + AERO_K * cd * speed * dt)
          const vsD = vs * drag, vyD = vy * drag
          if (cl > 0 && wAbs > 1e-5) {
            const speedD = speed * drag
            const magDv = AERO_K * cl * speedD * speedD * dt * (w >= 0 ? 1 : -1)
            const invSpeed = 1 / speed
            vs = vsD + vy * invSpeed * magDv
            vy = vyD - vs * invSpeed * magDv
          } else {
            vs = vsD
            vy = vyD
          }
        }
        vy -= 98 * dt
        const ns = s + vs * dt
        const ny = y + vy * dt
        if (crossesNet && !reachedNet) {
          const zA = z0 + uz * s
          const zB = z0 + uz * ns
          if (zB >= zFront && zA <= zBack) {
            const c = segNetClear(x0 + ux * s, y, zA, x0 + ux * ns, ny, zB)
            if (c < minNetClear) {
              minNetClear = c
              if (minNetClear < abortNetBelow) {
                trHitNet = true
                trHitNetRising = vy >= 0
                trLandS = ns
                trLandX = x0 + ux * ns
                trLandZ = zB
                trErr = ns - dist
                trNetClear = minNetClear
                return
              }
            }
          }
          if (zB >= zBack) {
            reachedNet = true
            if (stopAtNet) {
              trLandS = ns
              trLandX = x0 + ux * ns
              trLandZ = zB
              trErr = ns - dist
              trNetClear = minNetClear
              return
            }
          }
        }
        if (ny <= BALL_RADIUS_CELLS) {
          const frac = y > ny ? (y - BALL_RADIUS_CELLS) / (y - ny) : 0
          const landS = s + (ns - s) * frac
          trLandS = landS
          trLandX = x0 + ux * landS
          trLandZ = z0 + uz * landS
          trErr = landS - dist
          trNetClear = crossesNet && !reachedNet ? Math.min(minNetClear, -10) : minNetClear
          return
        }
        if (stopAtOvershoot && ns >= dist && vs > 2) {
          trLandS = ns
          trLandX = x0 + ux * ns
          trLandZ = z0 + uz * ns
          trErr = ns - dist + 1
          trNetClear = minNetClear
          return
        }
        s = ns
        y = ny
      }
      trLandS = s
      trLandX = x0 + ux * s
      trLandZ = z0 + uz * s
      trErr = s - dist
      trNetClear = reachedNet ? minNetClear : -10
    }

    type SolvedShot = { ux: number; uz: number; vh: number; vy: number; wTop: number; landX: number; landZ: number; netClear: number }

    const solveForTarget = (tx: number, tz: number, vhMax: number, minClear: number): SolvedShot | null => {
      const fx = tx - x0
      const fz = tz - z0
      const dist = Math.sqrt(fx * fx + fz * fz)
      if (dist < 0.5) return null
      const ux = fx / dist
      const uz = fz / dist
      const crossesNet = z0 < 0 && uz > 1e-4

      // Fast net-only pre-bound on vh (stops immediately on net clip or right after the tape).
      // Hitting the net while rising (`trHitNetRising`) means vh is too fast; hitting on the way
      // down (`vy < 0`) or falling short means vh is too slow.
      const netDt = z0 > -0.8 ? 1 / 120 : COARSE_DT
      let vhCap = vhMax
      if (crossesNet) {
        const wMax = TOPSPIN_BASE * clamp(vhMax / RALLY_SPEED, 0, 1)
        traceArc(ux, uz, dist, vhMax, 340, wMax, netDt, true, minClear)
        if (trHitNetRising) {
          const vhLo = z0 < -1.0 ? 2.0 : VH_MIN
          traceArc(ux, uz, dist, vhLo, 340, TOPSPIN_BASE * (vhLo / RALLY_SPEED), netDt, true, minClear)
          if (trHitNetRising) return null
          let loV = vhLo, hiV = vhMax
          for (let it = 0; it < 8; it++) {
            const mid = 0.5 * (loV + hiV)
            traceArc(ux, uz, dist, mid, 340, TOPSPIN_BASE * clamp(mid / RALLY_SPEED, 0, 1), netDt, true, minClear)
            if (trHitNetRising) hiV = mid
            else loV = mid
          }
          vhCap = loV
        }
      }

      const tryVh = (vh: number, exact: boolean, seedVy?: number) => {
        const wTop = TOPSPIN_BASE * clamp(vh / RALLY_SPEED, 0, 1)
        let vy = seedVy ?? 0
        if (seedVy === undefined) {
          // For low vh (<= 25), range increases monotonically up to vy = 340; skip bisection if 340 falls short.
          if (!exact && vh <= 25) {
            traceArc(ux, uz, dist, vh, 340, wTop, COARSE_DT, false, -Infinity, true)
            if (trErr < -1.2) {
              return { ux, uz, vh, vy: 340, wTop, landX: trLandX, landZ: trLandZ, err: trErr, netClear: trNetClear, ok: false }
            }
          }
          let lo = y0 < 12 ? -60 : -200
          let hi = 340
          for (let it = 0; it < 9; it++) {
            const mid = 0.5 * (lo + hi)
            traceArc(ux, uz, dist, vh, mid, wTop, COARSE_DT, false, -Infinity, true)
            if (trErr < 0) lo = mid
            else hi = mid
          }
          vy = 0.5 * (lo + hi)
        }
        traceArc(ux, uz, dist, vh, vy, wTop, exact ? SUBSTEP_DT : COARSE_DT)
        if (exact && Math.abs(trErr) > 0.12) {
          // Secant refinement at 480 Hz (typically 1-2 traces instead of 7 bisection traces).
          // Keep vy <= 340 so hang time stays under 5 s.
          let v0 = vy, e0 = trErr
          let v1 = clamp(vy + (e0 < 0 ? 1.5 : -1.5), -200, 340)
          traceArc(ux, uz, dist, vh, v1, wTop, SUBSTEP_DT)
          let e1 = trErr
          vy = v1
          for (let it = 0; it < 3 && Math.abs(e1) > 0.08; it++) {
            const denom = e1 - e0
            const next = Math.abs(denom) > 1e-5
              ? clamp(v1 - (e1 * (v1 - v0)) / denom, v1 - 6, v1 + 6)
              : clamp(v1 + (e1 < 0 ? 0.5 : -0.5), -200, 340)
            const vNext = clamp(next, -200, 340)
            traceArc(ux, uz, dist, vh, vNext, wTop, SUBSTEP_DT)
            v0 = v1; e0 = e1
            v1 = vNext; e1 = trErr
            vy = v1
          }
        }
        const inCourt = trLandZ > 0.4 && trLandZ <= halfL - 0.5 && Math.abs(trLandX) <= halfW - 0.5
        const ok = Math.abs(trErr) <= 1.2 && inCourt && (!crossesNet || trNetClear >= minClear)
        return { ux, uz, vh, vy, wTop, landX: trLandX, landZ: trLandZ, err: trErr, netClear: trNetClear, ok }
      }

      // 1. Try the fastest net-feasible speed at coarse dt first; only pay 480 Hz refinement if it passes.
      const fastCoarse = tryVh(vhCap, false)
      if (fastCoarse.ok) {
        const fastExact = tryVh(vhCap, true, fastCoarse.vy)
        if (fastExact.ok) return fastExact
      }
      // For low vh (<= 25), if even vhCap falls short at vy ≈ 340, slower horizontal speeds cannot reach it.
      if (vhCap <= 25 && fastCoarse.err < -1.2 && fastCoarse.vy > 320) return null

      const ladder = [220, 160, 110, 75, 50, 32, 20, 12, 6, 3, 1.5, 0.5, VH_MIN]
      let hiFail = vhCap
      let bestPass: ReturnType<typeof tryVh> | null = null
      for (const cand of ladder) {
        if (cand >= vhCap) continue
        const r = tryVh(cand, false)
        if (r.ok) {
          bestPass = r
          break
        }
        if (cand <= 25 && r.err < -1.2 && r.vy > 320) break
        hiFail = cand
      }
      if (!bestPass) return null
      let loPass = bestPass.vh
      let hi = hiFail
      for (let it = 0; it < 5; it++) {
        const mid = 0.5 * (loPass + hi)
        const r = tryVh(mid, false)
        if (r.ok) {
          loPass = mid
          bestPass = r
        } else {
          hi = mid
        }
      }
      const exactBest = tryVh(loPass, true, bestPass.vy)
      if (exactBest.ok) return exactBest
      // If 40 Hz barely cleared while 480 Hz was slightly under minClear, step down slightly.
      for (const scale of [0.92, 0.82]) {
        const safer = tryVh(Math.max(VH_MIN, loPass * scale), true)
        if (safer.ok) return safer
      }
      return null
    }

    const targetX = clamp((bodyAt[0] - o[0]) * -0.3, -20, 20)
    const targetZ = halfL * RALLY_DEPTH
    // 1. Primary target at RALLY_DEPTH (slows down smoothly when near the net to clear the tape).
    let solved = solveForTarget(targetX, targetZ, RALLY_SPEED, 0.8)

    // 2. When too low and too close for RALLY_DEPTH, lift it over into the deepest legal far-court spot.
    if (!solved) {
      const availClear = z0 < -TAPE_R ? -z0 - TAPE_R : 0.35
      const liftClear = clamp(availClear * 0.5, 0.004, 0.35)
      const liftX = clamp(x0 * 0.4, -(halfW - 6), halfW - 6)
      for (const candZ of [64, 48, 32, 20, 12, 6, 3]) {
        solved = solveForTarget(liftX, candZ, RALLY_SPEED, liftClear)
        if (solved) break
      }
    }

    // 3. When no legal in-bounds shot exists at all, choose the nearest miss OVER the net, never into it.
    if (!solved) {
      const aimX = clamp(x0 * 0.3, -20, 20)
      const fx = aimX - x0
      const fz = Math.max(4, 24 - z0)
      const dist = Math.max(1, Math.sqrt(fx * fx + fz * fz))
      const ux = fx / dist
      const uz = fz / dist
      let bestOver: { shot: SolvedShot; missDist: number } | null = null
      let bestClear: SolvedShot | null = null
      const fbDt = z0 > -0.7 && z0 <= -TAPE_R ? 1 / 120 : COARSE_DT
      for (const vy of [180, 240, 300, 340]) {
        for (const vh of [0.5, 0.65, 1, 2, 5, 12, 20, 35, 65, 110]) {
          traceArc(ux, uz, dist, vh, vy, 0, fbDt, false, bestOver ? 0.001 : -Infinity)
          const cand: SolvedShot = { ux, uz, vh, vy, wTop: 0, landX: trLandX, landZ: trLandZ, netClear: trNetClear }
          if (vh <= 25 && (!bestClear || cand.netClear > bestClear.netClear)) bestClear = cand
          if (cand.netClear > 0.001) {
            const dxOut = Math.max(0, Math.abs(trLandX) - halfW)
            const dzOut = trLandZ < 0 ? -trLandZ : Math.max(0, trLandZ - halfL)
            const missDist = Math.sqrt(dxOut * dxOut + dzOut * dzOut)
            if (!bestOver || missDist < bestOver.missDist) {
              if (cand.netClear < 0.15) traceArc(ux, uz, dist, vh, vy, 0, SUBSTEP_DT, true, 0.001)
              if (!trHitNet && trNetClear > 0.001) bestOver = { shot: cand, missDist }
            }
          }
        }
      }
      solved = bestOver?.shot ?? bestClear ?? { ux: 0, uz: 1, vh: 5, vy: 280, wTop: 0, landX: x0, landZ: 10, netClear: 0 }
    }

    const want: V3 = [solved.ux * solved.vh, solved.vy, solved.uz * solved.vh]
    // Topspin vector perpendicular to the shot plane: (w x u).y = -wTop < 0 (pure vertical Magnus dip).
    const wantSpin: V3 = [solved.uz * solved.wTop, 0, -solved.ux * solved.wTop]
    c.hitBall('near', want, wantSpin, 0.05)

    // Visual-only racket pose anchored at the ball on the hit tick, sweeping into follow-through along the shot.
    const shotDir = unit(want, [0, 0, 1])
    const faceNormal = unit(add(shotDir, [0, 0.12, 0]), [0, 0, 1])
    const faceUp = unit(sub([0, 1, 0], mul(faceNormal, faceNormal[1])), [0, 1, 0])
    visualRacket = {
      start: [centre[0], centre[1], centre[2]],
      end: add(centre, add(mul(shotDir, 3.8), mul(faceUp, 2.0))),
      backswing: sub(centre, add(mul(shotDir, 3.0), mul(faceUp, 1.8))),
      normal: faceNormal,
      up: faceUp,
      born: now,
      life: 0.22,
      awaitingHit: true,
    }
    return 'swing'
  }

  const farReturn = () => {
    const c = court
    if (!c || !sportsMod) return
    const ball = c.readBall()
    if (!ball) return
    // The far side's player sends it back deep into the near court with topspin.
    const o = c.origin
    const target: V3 = [o[0] + (Math.random() * 2 - 1) * 25, o[1], o[2] - sportsMod.ITF_COURT.halfLength * 0.6]
    const flat = [target[0] - ball.pos[0], target[2] - ball.pos[2]]
    const dist = Math.hypot(flat[0], flat[1])
    const safeDist = Math.max(1, dist)
    const dirX = dist > 1e-4 ? flat[0] / dist : 0
    const dirZ = dist > 1e-4 ? flat[1] / dist : -1
    const horiz = 260
    const t = safeDist / horiz
    const h = ball.pos[1] - o[1]
    const vy = (0.5 * 98 * t * t - h) / t + 12
    const vel: V3 = [dirX * horiz, vy, dirZ * horiz]
    c.spawnBall([ball.pos[0], Math.max(ball.pos[1], o[1] + 8), ball.pos[2]], vel, [-120, 0, 0], 'far', 'rally')
  }

  const handleTennis = (events: TennisCourtEvent[]) => {
    for (const e of events) {
      cb.onTennisEvent?.(e)
      if (e.type === 'racket') {
        tennisHits++
        if (visualRacket?.awaitingHit) {
          visualRacket.awaitingHit = false
          visualRacket.born = now
          const dx = e.pos[0] - visualRacket.start[0]
          const dy = e.pos[1] - visualRacket.start[1]
          const dz = e.pos[2] - visualRacket.start[2]
          if (dx !== 0 || dy !== 0 || dz !== 0) {
            visualRacket.start = [e.pos[0], e.pos[1], e.pos[2]]
            visualRacket.end = [visualRacket.end[0] + dx, visualRacket.end[1] + dy, visualRacket.end[2] + dz]
            visualRacket.backswing = [visualRacket.backswing[0] + dx, visualRacket.backswing[1] + dy, visualRacket.backswing[2] + dz]
          }
        }
      }
      if (e.type === 'bounce') {
        tennisBounces++
        if (e.side === 'far' && e.inBounds && e.bounceCount === 1) farReturnAt = now + RETURN_DELAY
      }
      if (e.type === 'point') farReturnAt = -1
    }
  }

  const updateTennis = (dt: number) => {
    if (!court) return
    tickAcc += dt
    const ticks = Math.min(8, Math.floor(tickAcc * 120))
    tickAcc -= ticks / 120
    if (tickAcc > 1 / 30) tickAcc = 0
    if (ticks > 0) handleTennis(court.step(ticks))
    if (farReturnAt >= 0 && now >= farReturnAt) {
      farReturnAt = -1
      farReturn()
    }
    const alpha = clamp(tickAcc * 120, 0, 1)
    const interp = court.readInterpolatedBall(alpha)
    if (interp) {
      ballVisualPos = [...interp.pos] as V3
      if (ticks > 0 || ballTrail.length === 0) {
        ballTrail.push([...interp.pos] as V3)
        if (ballTrail.length > 14) ballTrail.shift()
      }
    } else {
      ballVisualPos = null
      ballTrail.length = 0
    }
  }

  // ── Frame ──
  const update = (dt: number, at: Vec3, dir: Vec3) => {
    const step = clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1)
    now += step
    eye = [at[0], at[1], at[2]]
    aim = unit(dir)
    // Advance and expire muzzle bounce lights in simulation seconds so skipped light passes never queue stale flashes (#1566).
    for (let i = muzzleLights.length - 1; i >= 0; i--) {
      const ml = muzzleLights[i]
      ml.age += step
      if (ml.age >= ml.duration) muzzleLights.splice(i, 1)
    }
    updateFirearms(step)
    updateSaber(step)
    if (tool !== 'saber' && melee && glow.length) {
      // Kerfs cut before the saber was put away still cool.
      melee.step(step)
      glow = melee.glow()
    }
    if (laserHeld && tool === 'laser') fireLaser(eye, aim, step)
    for (let i = rockets.length - 1; i >= 0; i--) {
      const r = rockets[i]
      const t = Math.min(now, r.hitAt) - r.born
      r.pos = add(r.origin, mul(r.dir, ROCKET_SPEED * t))
      const last = r.trail[r.trail.length - 1]
      if (len(sub(r.pos, last)) > 6) r.trail.push([...r.pos] as V3)
      if (r.trail.length > 48) r.trail.shift()
      if (now >= r.hitAt) {
        if (r.hit) detonate(r, [...r.hit.pos] as V3)
        rockets.splice(i, 1)
      }
    }
    for (let i = tracers.length - 1; i >= 0; i--) if (now - tracers[i].born > Math.max(tracers[i].life, tracers[i].wakeLife)) tracers.splice(i, 1)
    for (let i = sparks.length - 1; i >= 0; i--) {
      const s = sparks[i]
      if (now - s.born > s.life) { sparks.splice(i, 1); continue }
      s.vel[1] -= 98 * step
      s.pos = add(s.pos, mul(s.vel, step))
    }
    for (let i = flashes.length - 1; i >= 0; i--) if (now - flashes[i].born > flashes[i].life) flashes.splice(i, 1)
    for (const c of cables) {
      if (c.winch) c.rest = Math.max(1, c.rest - c.winch * step)
    }
    if (reelSpeed !== 0 && now >= reelUntil) {
      // One notch of the wheel winds for a moment; holding it renews it.
      reelSpeed = 0
      const c = cables[cables.length - 1]
      if (c) {
        c.winch = 0
        cb.jointsSetWinch?.(c.id, 0)
      }
    }
    updateTennis(step)
  }

  // ── Draw list ──
  let list = new Float32Array(1024 * PRIM_FLOATS)
  let count = 0
  let base: V3 = [0, 0, 0]
  let look: V3 = [0, 0, -1]
  /** One capsule from `a` to `b` (a == b: a sprite), clipped to in front of the eye. */
  const prim = (a: Vec3, b: Vec3, ra: number, rb: number, rgb: Vec3, alpha: number, core: number, falloff: number, soft = 0.5, mode = 0) => {
    if (count >= MOST_PRIMS) return
    let pa = sub(a, base), pb = sub(b, base)
    const minZ = NEAR * 1.5
    const za = dot(pa, look), zb = dot(pb, look)
    if (za < minZ && zb < minZ) return
    if (za < minZ) pa = lerp(pb, pa, (zb - minZ) / (zb - za))
    else if (zb < minZ) pb = lerp(pa, pb, (za - minZ) / (za - zb))
    if (count * PRIM_FLOATS + PRIM_FLOATS > list.length) {
      const grown = new Float32Array(list.length * 2)
      grown.set(list)
      list = grown
    }
    const o = count * PRIM_FLOATS
    list[o] = pa[0]; list[o + 1] = pa[1]; list[o + 2] = pa[2]; list[o + 3] = ra
    list[o + 4] = pb[0]; list[o + 5] = pb[1]; list[o + 6] = pb[2]; list[o + 7] = rb
    list[o + 8] = rgb[0]; list[o + 9] = rgb[1]; list[o + 10] = rgb[2]; list[o + 11] = alpha
    list[o + 12] = core; list[o + 13] = falloff; list[o + 14] = soft; list[o + 15] = mode
    count++
  }
  const sprite = (at: Vec3, r: number, rgb: Vec3, alpha: number, core: number, falloff: number) => prim(at, at, r, r, rgb, alpha, core, falloff)

  const viewMount: WeaponMount = { weaponMesh: WEAPON_MESHES.saber, handR: new Float64Array(12) }
  const racketProgress = (time: number): number => {
    if (!visualRacket) return -1
    const age = time - visualRacket.born
    if (age < 0 || age > visualRacket.life) return -1
    return visualRacket.awaitingHit ? 0 : age / visualRacket.life
  }
  const racketEase = (t: number) => 1 - (1 - t) * (1 - t)
  const viewWeapon = (at: Vec3, dir: Vec3, dt: number): WeaponMount | null => {
    if (tool !== 'saber' && tool !== 'tennis') return null
    const time = now + clamp(Number.isFinite(dt) ? dt : 0, 0, 0.1)
    const model = WEAPON_MESHES[tool]
    const h = viewMount.handR
    viewMount.weaponMesh = model
    if (tool === 'saber') {
      const { pos, rot, bladeDir } = viewSaberPose(at, dir, time)
      h.set(quatTurn(rot, [1, 0, 0]), 0)
      h.set(mul(bladeDir, -1), 3)
      h.set(quatTurn(rot, [0, 0, -1]), 6)
      h.set(add(pos, mul(bladeDir, SABER_GRIP_LOCAL[1])), 9)
    } else {
      const t = racketProgress(time)
      if (visualRacket && t >= 0) {
        const rn = visualRacket.normal, ru = visualRacket.up
        const c = lerp(visualRacket.start, visualRacket.end, racketEase(t))
        h.set(unit(cross(ru, rn), [1, 0, 0]), 0)
        h.set(mul(ru, -1), 3)
        h.set(mul(rn, -1), 6)
        h.set(add(c, mul(ru, model.muzzle[1])), 9)
      } else {
        const { right, up, fwd } = eyeFrame(dir)
        h.set(right, 0)
        h.set(mul(fwd, -1), 3)
        h.set(mul(up, -1), 6)
        h.set(add(add(add(at, mul(fwd, 4)), mul(right, 2.7)), mul(up, -2.8)), 9)
      }
    }
    return viewMount
  }

  const drawList = (at: Vec3, forward: Vec3) => {
    count = 0
    base = [at[0], at[1], at[2]]
    look = unit(forward)
    const h = holder()
    // Saber: an HDR plasma halo round a white-hot core, with a soft outer bloom.
    if (lastBlade) {
      const { emitter, tip, radius } = lastBlade
      const c = saberColor
      prim(emitter, tip, radius * 2.4, radius * 2.0, mul(c, 1.1), 0, 0, 2.4, 0.3)
      prim(emitter, tip, radius * 1.0, radius * 0.85, mul(c, 4), 0, 5, 0.9, 0.2)
      if (h || cb.viewWeaponMesh?.()) {
        // Both view meshes meet the blade at its emitter.
        sprite(emitter, radius * 1.45, mul(c, 2.6), 0, 2.5, 2.2)
      } else {
        const hilt = sub(emitter, mul(unit(sub(tip, emitter)), 2.7))
        prim(hilt, emitter, 0.38, 0.38, [0.32, 0.33, 0.35], 1, 0, 0.12, 0.05)
      }
    }
    // Kerf: cooling molten cells, white-orange to dull red.
    for (let i = 0; i + 3 < glow.length; i += 4) {
      const h = glow[i + 3]
      if (h <= 0.01) continue
      const hot = Math.pow(h, 1.6)
      // Small and sharp, so neighbours run together into a glowing seam rather than a pile of beads.
      sprite([glow[i], glow[i + 1], glow[i + 2]], 0.32 + 0.12 * h, [HOT[0] * 2.2 * hot + saberColor[0] * 0.2 * hot, HOT[1] * 2.2 * hot * h, HOT[2] * 1.2 * hot * h], 0, 0.2 * hot * h, 3.5)
    }
    // Tracers (#1566): HDR velocity-stretched comet core + swirling heat-refraction wake.
    for (const t of tracers) {
      const age = now - t.born
      if (age < 0) continue
      const full = len(sub(t.b, t.a))
      if (full < 0.25) continue
      const dir = unit(sub(t.b, t.a))
      const flightSec = full / Math.max(t.speed, 1)
      const head = Math.min(full, age * t.speed)
      // Velocity-stretched tracer length: faster calibers draw longer luminous streaks.
      const stretchLen = clamp(t.speed * 0.0115, TRACER_LENGTH * 0.55, TRACER_LENGTH * 2.15)
      const tail = Math.max(0, head - stretchLen)
      const calBoost = 1 + t.caliber * 0.28
      if (head < full && head > tail + 0.1) {
        const hdrCol: Vec3 = t.ricochet
          ? [6.5 * calBoost, 3.6 * calBoost, 1.1]
          : [9.5 * calBoost, 6.4 * calBoost, 2.4 * calBoost]
        prim(
          add(t.a, mul(dir, tail)),
          add(t.a, mul(dir, head)),
          0.035 * calBoost,
          0.115 * calBoost,
          hdrCol,
          0,
          4.2 * calBoost,
          1.35,
          0.25,
          2,
        )
      }
      // Hot lingering tracer afterglow line.
      const fade = clamp(1 - (age - flightSec) / 0.11, 0, 1)
      if (fade > 0.02) {
        const glowStart = Math.max(0, head - Math.min(full, stretchLen * 2.4))
        prim(
          add(t.a, mul(dir, glowStart)),
          add(t.a, mul(dir, head)),
          0.025,
          0.055 * calBoost,
          [fade * 2.4 * calBoost, fade * 1.45 * calBoost, fade * 0.55],
          0,
          fade * 0.75,
          1.4,
          0.25,
          0,
        )
      }
      // Swirling heat-refraction wake trailing behind the supersonic bullet.
      const wakeFade = clamp(1 - (age - flightSec) / Math.max(0.08, t.wakeLife - flightSec), 0, 1)
      if (wakeFade > 0.03 && head > 2.0) {
        const wakeStart = Math.max(0, head - Math.min(full, 240))
        const wRadius = (0.36 + 0.34 * (1 - wakeFade)) * calBoost
        prim(
          add(t.a, mul(dir, wakeStart)),
          add(t.a, mul(dir, head)),
          wRadius * 1.15,
          wRadius * 0.65,
          [0.95 * wakeFade * 0.24, 0.88 * wakeFade * 0.21, 0.78 * wakeFade * 0.18],
          wakeFade * 0.09,
          wakeFade * 0.45,
          1.6,
          0.6,
          1,
        )
      }
    }
    // Sustained-fire barrel heat shimmer plume rising from a hot firearm muzzle (#1566).
    const activeFid = firearmIdOf(tool)
    if (activeFid) {
      const fst = firearmStateOf(activeFid)
      if (fst.barrelHeat > 0.22) {
        const heatK = clamp((fst.barrelHeat - 0.22) / 0.78, 0, 1)
        const muzzle = muzzleOf(base, look, tool ?? activeFid, h)
        const top = add(muzzle, [0, 2.2 + heatK * 2.4, 0])
        prim(
          muzzle,
          top,
          0.42 + heatK * 0.28,
          0.78 + heatK * 0.48,
          [0.95 * heatK * 0.20, 0.82 * heatK * 0.17, 0.68 * heatK * 0.14],
          heatK * 0.06,
          heatK * 0.35,
          1.8,
          0.7,
          1,
        )
      }
    }
    // Rockets: a hot exhaust, a white-hot nozzle, and grey smoke left along the way.
    for (const r of rockets) {
      for (let i = 1; i < r.trail.length; i++) {
        const k = i / r.trail.length
        prim(r.trail[i - 1], r.trail[i], 1.2 + 1.8 * (1 - k), 1.2 + 1.8 * (1 - k), mul([0.5, 0.5, 0.52], 0.35 * k), 0.35 * k, 0, 1.5, 1)
      }
      prim(r.pos, sub(r.pos, mul(r.dir, 3)), 0.35, 0.35, [0.25, 0.27, 0.22], 1, 0, 0.1, 0.05)
      sprite(sub(r.pos, mul(r.dir, 3.4)), 1.6, [9, 4.5, 1.2], 0, 3, 1.6)
    }
    // Laser: each bounce a red-hot beam with a white core.
    for (let i = 0; i < laserSegs.length; i++) {
      const s = laserSegs[i]
      const flicker = 0.85 + 0.15 * Math.sin(now * 90 + i)
      prim(s.a, s.b, 0.55, 0.55, mul([4, 0.5, 0.25], flicker), 0, 0, 2.4, 0.3)
      prim(s.a, s.b, 0.14, 0.14, [8, 1.6, 0.8], 0, 6, 0.8, 0.2)
      sprite(s.b, 1.4, [6, 1.6, 0.6], 0, 3, 1.8)
    }
    // Sparks and flashes.
    for (const s of sparks) {
      const k = 1 - (now - s.born) / s.life
      const tail = sub(s.pos, mul(s.vel, 0.012))
      if (s.kind === 'spark') {
        prim(tail, s.pos, 0.04, 0.07, mul(s.color, 6 * k), 0, 1.5 * k, 1, 0.2)
      } else {
        const alpha = k * (s.kind === 'flesh' ? 0.72 : 0.32)
        const size = s.kind === 'flesh' ? 0.12 : 0.18 + (1 - k) * 0.22
        prim(tail, s.pos, size * 0.5, size, mul(s.color, alpha), alpha, 0, 1.1, 0.3)
      }
    }
    for (const f of flashes) {
      const k = 1 - (now - f.born) / f.life
      sprite(f.at, f.radius * (0.6 + 0.4 * (1 - k)), mul(f.color, k * k), 0, k, 2)
    }
    // Cables: steel lines that sag when slack (a parabola standing in for the catenary).
    const anchorNow = (a: CableAnchor): V3 => {
      const p = cb.anchorAt?.(a)
      return p ? [p[0], p[1], p[2]] : [a.pos[0], a.pos[1], a.pos[2]]
    }
    for (const c of cables) {
      const pa = anchorNow(c.a), pb = anchorNow(c.b)
      const span = len(sub(pb, pa))
      const slack = Math.max(0, c.rest - span)
      const sag = span > 0.01 ? Math.sqrt((3 * span * slack) / 8) : 0
      let prev = pa
      const n = 16
      for (let i = 1; i <= n; i++) {
        const t = i / n
        const p = lerp(pa, pb, t)
        p[1] -= sag * 4 * t * (1 - t)
        prim(prev, p, 0.12, 0.12, STEEL, 1, 0, 0.15, 0.05)
        prev = p
      }
    }
    if (pending) {
      sprite(pending.pos, 0.6, [2.2, 1.6, 0.3], 0, 1, 1.5)
      if (tool === 'grapple') {
        const handEnd = h ? worldFromHand(h, WEAPON_MESHES.grapple.muzzle) : add(base, mul(aim, 12))
        prim(pending.pos, handEnd, 0.05, 0.05, [0.5, 0.45, 0.3], 0, 0, 1, 0.2)
      }
    }
    // Tennis: the court's lines and net, an optic-yellow ball and its spin trail.
    if (court && sportsMod) {
      const { ITF_COURT, RACKET_SPEC } = sportsMod
      const o = court.origin
      const y = o[1] + 0.06
      const hw = court.activeHalfWidth, hl = ITF_COURT.halfLength, sl = ITF_COURT.serviceLineDist
      const line = (x0: number, z0: number, x1: number, z1: number) => prim([o[0] + x0, y, o[2] + z0], [o[0] + x1, y, o[2] + z1], 0.25, 0.25, mul([0.85, 0.85, 0.82], 0.9), 0.9, 0, 0.2, 0.05)
      line(-hw, -hl, hw, -hl); line(-hw, hl, hw, hl)
      line(-hw, -hl, -hw, hl); line(hw, -hl, hw, hl)
      line(-ITF_COURT.singlesHalfWidth, -sl, ITF_COURT.singlesHalfWidth, -sl)
      line(-ITF_COURT.singlesHalfWidth, sl, ITF_COURT.singlesHalfWidth, sl)
      line(0, -sl, 0, sl)
      const nh = ITF_COURT.netCenterHeight, ns = ITF_COURT.netHalfSpan
      prim([o[0] - ns, o[1] + nh, o[2]], [o[0] + ns, o[1] + nh, o[2]], 0.25, 0.25, [0.9, 0.9, 0.9], 1, 0, 0.15, 0.05)
      for (const k of [0.33, 0.66]) prim([o[0] - ns, o[1] + nh * k, o[2]], [o[0] + ns, o[1] + nh * k, o[2]], 0.06, 0.06, mul([0.08, 0.08, 0.08], 0.5), 0.5, 0, 0.2, 0.05)
      for (let x = -ns; x <= ns + 0.01; x += 8) prim([o[0] + x, o[1], o[2]], [o[0] + x, o[1] + nh, o[2]], 0.08, 0.08, mul([0.08, 0.08, 0.08], 0.6), 0.6, 0, 0.2, 0.05)
      prim([o[0] - ns, o[1], o[2]], [o[0] - ns, o[1] + nh + 0.5, o[2]], 0.4, 0.4, [0.12, 0.2, 0.14], 1, 0, 0.1, 0.05)
      prim([o[0] + ns, o[1], o[2]], [o[0] + ns, o[1] + nh + 0.5, o[2]], 0.4, 0.4, [0.12, 0.2, 0.14], 1, 0, 0.1, 0.05)
      for (let i = 1; i < ballTrail.length; i++) {
        const k = i / ballTrail.length
        prim(ballTrail[i - 1], ballTrail[i], 0.12 * k, 0.2 * k, mul(BALL_YELLOW, 0.6 * k), 0, 0, 1.2, 0.2)
      }
      const ball = ballVisualPos ?? ballTrail[ballTrail.length - 1]
      if (ball) {
        // A real ball is a pixel across at rally distance: a soft optic-yellow glow keeps it in sight.
        sprite(ball, 1.2, mul(BALL_YELLOW, 0.9), 0, 0.25, 2.5)
        sprite(ball, 0.335, BALL_YELLOW, 1, 0, 0.12)
      }
      // Visual-only racket swing anchored at contact and sweeping through follow-through (never pushes the ball).
      if (visualRacket) {
        const t = racketProgress(now)
        if (t >= 0) {
          const ease = racketEase(t)
          const fade = 1 - t * t
          const cPos = lerp(visualRacket.start, visualRacket.end, ease)
          const trailPos = ease < 0.35
            ? lerp(visualRacket.backswing, visualRacket.start, ease / 0.35)
            : lerp(visualRacket.start, visualRacket.end, ease - 0.35)
          if (!h && !cb.viewWeaponMesh?.()) {
            const rn = visualRacket.normal
            const ru = visualRacket.up
            const rr = unit(cross(ru, rn), [1, 0, 0])
            const semiA = RACKET_SPEC.semiA
            const semiB = RACKET_SPEC.semiB
            const rimPt = (ang: number): V3 =>
              add(cPos, add(mul(rr, semiB * Math.cos(ang)), mul(ru, semiA * Math.sin(ang))))
            const segs = 12
            const rimColor = mul([0.16, 0.18, 0.22], fade)
            const strAlpha = 0.55 * fade
            const strColor = mul([0.85, 0.86, 0.82], strAlpha)
            let prevPt = rimPt(0)
            for (let i = 1; i <= segs; i++) {
              const pt = rimPt((i / segs) * Math.PI * 2)
              prim(prevPt, pt, 0.09, 0.09, rimColor, fade, 0, 0.15, 0.05)
              prevPt = pt
            }
            // Cross strings and handle throat.
            prim(add(cPos, mul(ru, -semiA)), add(cPos, mul(ru, semiA)), 0.03, 0.03, strColor, strAlpha, 0, 0.2, 0.05)
            prim(add(cPos, mul(rr, -semiB)), add(cPos, mul(rr, semiB)), 0.03, 0.03, strColor, strAlpha, 0, 0.2, 0.05)
            const neckL = rimPt(-Math.PI * 0.62)
            const neckR = rimPt(-Math.PI * 0.38)
            const throat = add(cPos, mul(ru, -semiA - 1.0))
            const grip = add(cPos, mul(ru, -semiA - 3.0))
            prim(neckL, throat, 0.08, 0.08, rimColor, fade, 0, 0.15, 0.05)
            prim(neckR, throat, 0.08, 0.08, rimColor, fade, 0, 0.15, 0.05)
            prim(throat, grip, 0.12, 0.13, mul([0.12, 0.12, 0.14], fade), fade, 0, 0.12, 0.05)
          }
          prim(trailPos, cPos, 0.25, 0.08, mul([0.9, 0.95, 1.0], 0.45 * fade), 0, 0.2 * fade, 1.4, 0.2)
        } else {
          visualRacket = null
        }
      }
    }
    return { data: list, count }
  }

  const action = (peekDt = 0): WeaponAction => {
    const tNow = now + clamp(Number.isFinite(peekDt) ? peekDt : 0, 0, 0.1)
    let swinging = swingAt >= 0
    let swingT = swinging ? Math.max(0, tNow - swingAt) : -1
    let side = swingSide
    if (swinging && swingT >= SWING_TIME + RECOVER_TIME) {
      swinging = false
      swingT = -1
      side = -swingSide
    }
    const fid = firearmIdOf(tool)
    const fst = fid ? firearmStateOf(fid) : null
    const fspec = fid ? WEAPONS[fid] : null
    return {
      tool,
      now: tNow,
      saberIgnited,
      saberSwinging: swinging,
      saberSwingT: swingT,
      saberSwingSide: side,
      saberSwingTime: SWING_TIME,
      saberRecoverTime: RECOVER_TIME,
      laserFiring: laserHeld,
      lastFireTool,
      lastFireAge: lastFireTool ? Math.max(0, tNow - lastFireAt) : Infinity,
      crouching: movement.crouching,
      reloading: fst?.reloading ?? false,
      reloadProgress: fst && fspec && fst.reloading && fspec.reloadSec > 0 ? clamp(1 - fst.reloadTimer / fspec.reloadSec, 0, 1) : 0,
      boltProgress: fst && fspec && fst.boltTimer > 0 && fspec.boltSec > 0 ? clamp(1 - fst.boltTimer / fspec.boltSec, 0, 1) : 0,
      zoomStage: fst && !fst.reloading ? fst.zoomStage : 0,
    }
  }

  const state = (): CombatToolsState => {
    const activeFid = firearmIdOf(tool)
    return {
      tool,
      saber: { id: saberId, physics: !!melee, ignited: saberIgnited, extension: saberExt, tipSpeed: saberTip, swinging: swingAt >= 0, carved: carvedCount, clashes },
      rifle: { shots, tracers: tracers.filter((t) => !t.ricochet && now - t.born <= t.life).length, ricochets },
      firearm: telemetryOf(tool),
      barrelHeat: activeFid ? firearmStateOf(activeFid).barrelHeat : 0,
      rocket: { fired: rocketsFired, inFlight: rockets.length, blasts },
      laser: { firing: laserHeld, segments: laserSegs.length, reflections: laserReflections },
      grapple: { phase: pending ? 'anchored' : 'idle', cables: cables.length, refused, pending: pending ? pending.pos : null, winch: reelSpeed },
      tennis: { ready: !!court, phase: court ? court.phase : 'off', ballId: court ? court.ballId : 0, score: court ? court.getScore() : null, hits: tennisHits, bounces: tennisBounces },
      glowCells: glow.length / 4,
    }
  }

  const emitLights = (sink: LocalLightSink): void => {
    if (reducedFlash) {
      muzzleLights.length = 0
      return
    }
    for (let i = muzzleLights.length - 1; i >= 0; i--) {
      const ml = muzzleLights[i]
      if (ml.age >= ml.duration) {
        muzzleLights.splice(i, 1)
        continue
      }
      // Smooth time-based decay: single shots punch on frame 1 (100%) and settle smoothly over ~36 ms;
      // rapid auto-fire holds a flat 0%-ripple plateau while firing continues and fades smoothly to 0 on release.
      let env: number
      if (ml.steady) {
        if (ml.age <= MUZZLE_AUTO_PLATEAU_SEC) {
          env = 1.0
        } else {
          const u = Math.max(0, 1 - (ml.age - MUZZLE_AUTO_PLATEAU_SEC) / Math.max(ml.duration - MUZZLE_AUTO_PLATEAU_SEC, 1e-4))
          env = u * u
        }
      } else {
        env = Math.max(0, 1 - ml.age / Math.max(ml.duration, 1e-4))
      }
      const k = ml.intensity * env
      if (k <= 0.01) continue
      sink.addPoint(
        ml.pos[0], ml.pos[1], ml.pos[2],
        ml.color[0] * k, ml.color[1] * k, ml.color[2] * k,
        ml.range,
        ml.range * 0.24,
        1.15,
        160,
        LIGHT_EXTRA,
      )
    }
  }

  const opticsFeed = (at: Vec3, forward: Vec3): CombatOpticsFeed => {
    const activeFid = firearmIdOf(tool)
    const fst = activeFid ? firearmStateOf(activeFid) : null
    const barrelHeat = fst ? fst.barrelHeat : 0
    const fl = Math.hypot(forward[0], forward[1], forward[2]) || 1
    opticsDirScratch[0] = forward[0] / fl
    opticsDirScratch[1] = forward[1] / fl
    opticsDirScratch[2] = forward[2] / fl
    const h = holder()
    let barrelPos: V3 | null = null
    let barrelDir: V3 | null = null
    if (activeFid) {
      if (h) {
        const hl = Math.hypot(h.handUp[0], h.handUp[1], h.handUp[2]) || 1
        opticsBarrelDirScratch[0] = -h.handUp[0] / hl
        opticsBarrelDirScratch[1] = -h.handUp[1] / hl
        opticsBarrelDirScratch[2] = -h.handUp[2] / hl
        const localMuz = WEAPON_MESHES[tool ?? activeFid]?.muzzle
        if (localMuz) {
          opticsBarrelPosScratch[0] = h.handPos[0] + h.handRight[0] * localMuz[0] + h.handUp[0] * localMuz[1] + h.handBack[0] * localMuz[2]
          opticsBarrelPosScratch[1] = h.handPos[1] + h.handRight[1] * localMuz[0] + h.handUp[1] * localMuz[1] + h.handBack[1] * localMuz[2]
          opticsBarrelPosScratch[2] = h.handPos[2] + h.handRight[2] * localMuz[0] + h.handUp[2] * localMuz[1] + h.handBack[2] * localMuz[2]
        } else {
          opticsBarrelPosScratch[0] = h.handPos[0] + opticsBarrelDirScratch[0] * 3.5
          opticsBarrelPosScratch[1] = h.handPos[1] + opticsBarrelDirScratch[1] * 3.5
          opticsBarrelPosScratch[2] = h.handPos[2] + opticsBarrelDirScratch[2] * 3.5
        }
      } else {
        opticsBarrelDirScratch[0] = opticsDirScratch[0]
        opticsBarrelDirScratch[1] = opticsDirScratch[1]
        opticsBarrelDirScratch[2] = opticsDirScratch[2]
        const rx = -opticsDirScratch[2], rz = opticsDirScratch[0]
        const rl = Math.hypot(rx, rz) || 1
        const rnx = rx / rl, rnz = rz / rl
        const ux = rnz * opticsDirScratch[1]
        const uy = -rnx * opticsDirScratch[2] + rnz * opticsDirScratch[0]
        const uz = -rnx * opticsDirScratch[1]
        opticsBarrelPosScratch[0] = at[0] + rnx * 1.4 - ux * 1.1 + opticsDirScratch[0] * 4.5
        opticsBarrelPosScratch[1] = at[1] - uy * 1.1 + opticsDirScratch[1] * 4.5
        opticsBarrelPosScratch[2] = at[2] + rnz * 1.4 - uz * 1.1 + opticsDirScratch[2] * 4.5
      }
      barrelPos = opticsBarrelPosScratch
      barrelDir = opticsBarrelDirScratch
    }
    opticsWakesScratch.length = 0
    for (let i = 0; i < tracers.length && opticsWakesScratch.length < 8; i++) {
      const t = tracers[i]
      const age = now - t.born
      if (age < 0) continue
      const dx = t.b[0] - t.a[0], dy = t.b[1] - t.a[1], dz = t.b[2] - t.a[2]
      const full = Math.hypot(dx, dy, dz)
      if (full < 1) continue
      const flightSec = full / Math.max(t.speed, 1)
      const wakeFade = clamp(1 - (age - flightSec) / Math.max(0.08, t.wakeLife - flightSec), 0, 1)
      if (wakeFade <= 0.04) continue
      const invF = 1 / full
      const dirX = dx * invF, dirY = dy * invF, dirZ = dz * invF
      const head = Math.min(full, age * t.speed)
      const wakeStart = Math.max(0, head - Math.min(full, 220))
      if (head <= wakeStart + 0.5) continue
      const slot = opticsWakePool[opticsWakesScratch.length]
      slot.a[0] = t.a[0] + dirX * wakeStart
      slot.a[1] = t.a[1] + dirY * wakeStart
      slot.a[2] = t.a[2] + dirZ * wakeStart
      slot.b[0] = t.a[0] + dirX * head
      slot.b[1] = t.a[1] + dirY * head
      slot.b[2] = t.a[2] + dirZ * head
      slot.radius = (0.45 + 0.35 * (1 - wakeFade)) * (1 + t.caliber * 0.25)
      slot.strength = wakeFade * (0.65 + t.caliber * 0.2)
      opticsWakesScratch.push(slot)
    }
    const adsActive = Boolean(activeFid && !fst?.reloading && (aimHeld || closeShoulder || (fst?.zoomStage ?? 0) > 0))
    const wantReticle = Boolean(activeFid && !fst?.reloading && (adsActive || laserHeld || (tool !== null && lastFireTool === tool && now - lastFireAt < 0.65)))
    let reticle: CombatReticleTarget | null = null
    if (wantReticle && barrelPos) {
      const moved =
        Math.abs(at[0] - cachedReticleEye[0]) > 0.05 ||
        Math.abs(at[1] - cachedReticleEye[1]) > 0.05 ||
        Math.abs(at[2] - cachedReticleEye[2]) > 0.05 ||
        (opticsDirScratch[0] * cachedReticleDir[0] + opticsDirScratch[1] * cachedReticleDir[1] + opticsDirScratch[2] * cachedReticleDir[2]) < 0.99995 ||
        Math.abs(now - cachedReticleAt) > 0.03
      if (moved) {
        cachedReticleEye[0] = at[0]; cachedReticleEye[1] = at[1]; cachedReticleEye[2] = at[2]
        cachedReticleDir[0] = opticsDirScratch[0]; cachedReticleDir[1] = opticsDirScratch[1]; cachedReticleDir[2] = opticsDirScratch[2]
        cachedReticleAt = now
        const spec = WEAPONS[activeFid!]
        const raycast = cb.firearmRaycast ?? cb.raycast
        const aimRes = resolveAim(at, opticsDirScratch, Math.min(spec.range, 2400), h, raycast)
        if (aimRes.hit) {
          const tel = telemetryOf(tool)
          const hx = aimRes.hit.pos[0] - at[0], hy = aimRes.hit.pos[1] - at[1], hz = aimRes.hit.pos[2] - at[2]
          const hl = Math.hypot(hx, hy, hz) || 1
          cachedReticleScratch.origin[0] = barrelPos[0]; cachedReticleScratch.origin[1] = barrelPos[1]; cachedReticleScratch.origin[2] = barrelPos[2]
          cachedReticleScratch.pos[0] = aimRes.hit.pos[0]; cachedReticleScratch.pos[1] = aimRes.hit.pos[1]; cachedReticleScratch.pos[2] = aimRes.hit.pos[2]
          cachedReticleScratch.normal[0] = aimRes.hit.normal[0]; cachedReticleScratch.normal[1] = aimRes.hit.normal[1]; cachedReticleScratch.normal[2] = aimRes.hit.normal[2]
          cachedReticleScratch.dir[0] = hx / hl; cachedReticleScratch.dir[1] = hy / hl; cachedReticleScratch.dir[2] = hz / hl
          cachedReticleScratch.dist = aimRes.hit.dist
          cachedReticleScratch.spreadRad = tel?.spreadRad ?? spec.baseInaccuracyRad
          cachedReticleScratch.onHostile = aimRes.hit.npcSeed !== undefined || Boolean(aimRes.hit.car)
          cachedReticle = cachedReticleScratch
        } else {
          cachedReticle = null
        }
      }
      reticle = cachedReticle
    } else {
      cachedReticle = null
    }
    opticsFeedScratch.barrelHeat = barrelHeat
    opticsFeedScratch.barrelPos = barrelPos
    opticsFeedScratch.barrelDir = barrelDir
    opticsFeedScratch.reticle = reticle
    opticsFeedScratch.adsActive = adsActive
    opticsFeedScratch.reducedFlash = reducedFlash
    return opticsFeedScratch
  }

  const ignite = (on?: boolean) => {
    const want = on ?? !saberIgnited
    if (want === saberIgnited) return
    ensureSaber()
    saberIgnited = want
    if (melee && saberId) melee.ignite(saberId, want)
    const at = lastBlade ? lastBlade.emitter : holder()?.handPos ?? eye
    if (want) audio?.saberIgnite?.({ at })
    else audio?.saberRetract?.({ at })
  }

  return {
    get tool() { return tool },
    select(next) {
      if (next === tool) return
      aimHeld = closeShoulder = false
      lastFireTool = null
      const prevFid = firearmIdOf(tool)
      if (prevFid) {
        const pst = firearmStateOf(prevFid)
        // Switching away cancels an in-progress reload, drops scope zoom, and releases trigger.
        pst.reloading = false
        pst.reloadTimer = 0
        pst.zoomStage = 0
        pst.pendingBoltZoom = 0
      }
      triggerHeld = false
      semiFired = false
      if (tool === 'laser') stopLaser()
      if (tool === 'saber' && next !== 'saber') {
        if (saberIgnited) ignite(false)
        // Put away: out of the arena, so nothing is stepped at a hand that has gone.
        if (melee && saberId) melee.remove(saberId)
        saberId = 0
        saberExt = 0
        swingAt = -1
        lastBlade = null
        lastBladeDir = null
      }
      if (tool === 'grapple') pending = null
      tool = next
      const nextFid = firearmIdOf(next)
      if (nextFid) {
        const nst = firearmStateOf(nextFid)
        nst.zoomStage = 0
        nst.pendingBoltZoom = 0
        resetFirearmRecoil(nst)
      }
    },
    primary(at, dir, down) {
      if (!tool) return
      eye = [at[0], at[1], at[2]]
      aim = unit(dir)
      const fid = firearmIdOf(tool)
      if (fid) {
        if (!down) {
          triggerHeld = false
          semiFired = false
          return
        }
        triggerHeld = true
        const spec = WEAPONS[fid]
        if (spec.fireMode !== 'auto' && semiFired) return
        fireFirearm(fid, at, dir, false, 0)
        if (spec.fireMode !== 'auto') semiFired = true
        return
      }
      switch (tool) {
        case 'saber':
          if (!down) return
          if (!saberIgnited) ignite(true)
          if (swingAt < 0) swingAt = now
          return
        case 'rocket': if (down) fireRocket(at, dir); return
        case 'laser': if (down) fireLaser(at, dir, 1 / 60); else stopLaser(); return
        case 'grapple': if (down) grappleClick(at, dir); return
        case 'tennis': if (down) tennisClick(at, dir); return
      }
    },
    setAim,
    zoomBy,
    get shoulderZoom() {
      const st = activeFirearm()
      if (st?.reloading || st?.zoomStage) return 1
      return closeShoulder ? 1.5 : aimHeld ? 1.2 : 1
    },
    get raised() {
      // Span one recoil and recovery, including the gaps between automatic shots.
      // A dry click or a held semi-auto trigger cannot prolong the pose.
      const st = activeFirearm()
      return !st?.reloading && (aimHeld || closeShoulder || !!st?.zoomStage || laserHeld ||
        (tool !== null && lastFireTool === tool && now - lastFireAt < 0.45))
    },
    secondary(at, dir) {
      void at; void dir
      const fid = firearmIdOf(tool)
      if (fid && WEAPONS[fid].zoomFactors.length > 1) {
        cycleZoom()
        return
      }
      if (fid || tool === 'rocket' || tool === 'laser') {
        if (!activeFirearm()?.reloading) closeShoulder = !closeShoulder
      } else if (tool === 'saber') ignite()
      else if (tool === 'grapple') pending = null
      else if (tool === 'tennis' && court) court.resetMatch('near')
    },
    reload: startReload,
    cycleZoom,
    setMovement(sample) {
      if (typeof sample.speed === 'number' && Number.isFinite(sample.speed)) movement.speed = Math.max(0, sample.speed)
      if (typeof sample.airborne === 'boolean') movement.airborne = sample.airborne
      if (typeof sample.crouching === 'boolean') movement.crouching = sample.crouching
    },
    telemetry: () => telemetryOf(tool),
    reel,
    ignite,
    swing() { if (swingAt < 0) swingAt = now },
    fireRifle,
    addTracer(from, to, opts) {
      const a: V3 = [from[0], from[1], from[2]]
      const b: V3 = [to[0], to[1], to[2]]
      const speed = opts?.speed ?? BULLET_SPEED * 0.72
      const dist = len(sub(b, a))
      if (dist < 0.5) return
      const flightSec = dist / speed
      tracers.push({ a, b, born: now, speed, life: flightSec + 0.11, wakeLife: flightSec + 0.28, ricochet: !!opts?.ricochet, caliber: 1 })
    },
    fireRocket,
    fireLaser,
    stopLaser,
    grappleClick,
    tennisSetup,
    tennisClick,
    update,
    drawList,
    viewWeapon,
    prepare(to, view, time) {
      void time
      if (!renderer) return false
      const { data, count: n } = drawList(view.eye, view.forward)
      return renderer.prepare(to, view, data, n, now)
    },
    record(pass, withReactive = false) {
      renderer?.record(pass, withReactive)
    },
    draw(encoder, to, view, time) {
      void time
      if (!renderer) return
      const { data, count: n } = drawList(view.eye, view.forward)
      renderer.draw(encoder, to, view, data, n, now)
    },
    emitLights,
    setReducedFlash(on) {
      reducedFlash = Boolean(on)
      if (reducedFlash) muzzleLights.length = 0
    },
    get reducedFlash() { return reducedFlash },
    opticsFeed,
    action,
    clear(removeJoints = false) {
      aimHeld = closeShoulder = false
      stopLaser()
      if (removeJoints) {
        for (const c of cables) cb.jointsRemove?.(c.id)
      }
      cables.length = 0
      pending = null
      reelSpeed = 0
      reelUntil = -1
      rockets.length = 0
      tracers.length = 0
      muzzleLights.length = 0
      sparks.length = 0
      flashes.length = 0
      cachedReticle = null
      lastFullBounceAt = -Infinity
      glow = new Float32Array(0)
      ballTrail.length = 0
      ballVisualPos = null
      visualRacket = null
      lastFireTool = null
      lastFireAt = -1e9
      lastRocketAt = -Infinity
      swingAt = -1
      lastBlade = null
      lastBladeDir = null
      triggerHeld = false
      semiFired = false
      for (const fid of FIREARM_IDS) firearms.set(fid, makeFirearmRuntime(WEAPONS[fid]))
    },
    state,
    destroy() {
      stopLaser()
      dropSaber()
      renderer?.destroy()
    },
  }
}

// ── The renderer: capsules facing the eye, depth-tested against the scene ───

const CODE = /* wgsl */ `
struct U {
  right: vec3f, tanHalf: f32,
  up: vec3f, aspect: f32,
  forward: vec3f, resX: f32,
  resY: f32, time: f32, pad0: f32, pad1: f32,
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var depthTex: texture_depth_2d;
const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) seen: vec3f,
  @location(1) uv: vec2f,
  @location(2) @interpolate(flat) colour: vec4f,
  @location(3) @interpolate(flat) look: vec4f,
  @location(4) @interpolate(flat) span: vec4f,
}

@vertex fn vs(@builtin(vertex_index) vi: u32, @location(0) a: vec4f, @location(1) b: vec4f, @location(2) colour: vec4f, @location(3) look: vec4f) -> VOut {
  let ab = b.xyz - a.xyz;
  let lenAB = length(ab);
  var dir = u.right;
  var side = u.up;
  if (lenAB > 1e-4) {
    dir = ab / lenAB;
    let mid = (a.xyz + b.xyz) * 0.5;
    let toEye = -mid / max(length(mid), 1e-4);
    let c = cross(dir, toEye);
    let cl = length(c);
    if (cl > 1e-3) { side = c / cl; } else { side = normalize(cross(dir, u.forward + u.up * 0.01)); }
  }
  // Never thinner than about one and a half pixels, however far.
  let pix = 2.0 * u.tanHalf / max(u.resY, 1.0);
  let da = max(dot(a.xyz, u.forward), NEAR_Z);
  let db = max(dot(b.xyz, u.forward), NEAR_Z);
  let ra = max(a.w, da * pix * 0.75);
  let rb = max(b.w, db * pix * 0.75);
  let rq = max(ra, rb);
  let s = f32(vi & 1u) * 2.0 - 1.0;
  let atEnd = (vi & 2u) != 0u;
  let t = select(-rq, lenAB + rq, atEnd);
  let world = a.xyz + dir * t + side * (s * rq);
  let d = dot(world, u.forward);
  var out: VOut;
  out.pos = vec4f(dot(world, u.right) / (u.tanHalf * u.aspect), dot(world, u.up) / u.tanHalf, NEAR_Z, d);
  out.seen = world;
  out.uv = vec2f(t, s * rq);
  out.colour = colour;
  out.look = look;
  out.span = vec4f(lenAB, ra, rb, rq);
  return out;
}

fn combatHash(p: vec2f) -> f32 {
  let q = fract(p * vec2f(127.1, 311.7));
  return fract((q.x + q.y) * dot(q, q + 19.19));
}

fn combatNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let e = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(combatHash(i), combatHash(i + vec2f(1.0, 0.0)), e.x),
    mix(combatHash(i + vec2f(0.0, 1.0)), combatHash(i + vec2f(1.0, 1.0)), e.x),
    e.y,
  );
}

struct CombatShade {
  colour: vec4f,
  reactive: f32,
}

fn evalCombatFs(in: VOut) -> CombatShade {
  let maxCoord = vec2i(max(i32(u.resX) - 1, 0), max(i32(u.resY) - 1, 0));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), maxCoord);
  let sceneD = textureLoad(depthTex, px, 0);
  let sceneZ = select(FAR_Z, min(NEAR_Z / max(sceneD, 1e-7), FAR_Z), sceneD > 0.0);
  let fragZ = dot(in.seen, u.forward);
  if (fragZ <= NEAR_Z || fragZ >= sceneZ) { discard; }
  let lenAB = in.span.x;
  let along = clamp(in.uv.x, 0.0, lenAB);
  let f = select(along / max(lenAB, 1e-4), 0.0, lenAB <= 1e-4);
  let r = max(mix(in.span.y, in.span.z, f), 1e-4);
  let dist = length(vec2f(in.uv.x - along, in.uv.y)) / r;
  if (dist >= 1.0) { discard; }
  // C1-smooth depth intersection fade eliminates hard seams against walls & cover.
  let rawSoft = saturate((sceneZ - fragZ) / max(r * 4.0 * in.look.z, 0.05));
  let fade = rawSoft * rawSoft * (3.0 - 2.0 * rawSoft);
  let mode = u32(in.look.w + 0.5);

  var outCol = vec4f(0.0);
  var react = 0.0;
  if (mode == 1u) {
    // Mode 1: Swirling heat-refraction wake / barrel shimmer ribbon.
    let scroll = vec2f(in.uv.x * 0.42 - u.time * 18.0, in.uv.y / r * 2.6);
    let n0 = combatNoise(scroll);
    let warp = vec2f(n0 - 0.5, combatNoise(scroll + vec2f(4.3, 1.9)) - 0.5);
    let n1 = combatNoise(scroll * 2.1 + warp * 1.45 + vec2f(0.0, sin(in.uv.x * 0.8 + u.time * 14.0) * 0.6));
    let swirl = smoothstep(0.26, 0.86, n0 * 0.55 + n1 * 0.45);
    let radial = pow(1.0 - dist, max(in.look.y, 0.5));
    let endTaper = smoothstep(0.0, 0.14, f) * (1.0 - smoothstep(0.86, 1.0, f));
    let wisp = swirl * radial * max(endTaper, select(0.0, 1.0, lenAB <= 1e-4));
    // Subtle warm chromatic mirage glint along turbulent eddies.
    let glint = pow(swirl, 2.6) * in.look.x * radial;
    let rgb = in.colour.rgb * wisp + vec3f(0.75, 0.58, 0.36) * glint;
    outCol = vec4f(rgb, in.colour.a * wisp) * fade;
    react = clamp(wisp * 0.72, 0.0, 0.85) * fade;
  } else if (mode == 2u) {
    // Mode 2: HDR velocity-stretched bullet tracer comet (bright leading head, razor core, tapered plasma tail).
    let tailTaper = pow(clamp(f, 0.0, 1.0), 0.72);
    let tipBoost = 1.0 + 1.35 * smoothstep(0.78, 1.0, f);
    let halo = pow(1.0 - dist, max(in.look.y, 0.05)) * (0.28 + 0.72 * tailTaper);
    let coreMask = (1.0 - smoothstep(0.0, 0.36, dist)) * (0.35 + 0.65 * tailTaper) * tipBoost;
    let rgb = in.colour.rgb * halo * tipBoost + vec3f(1.0, 0.96, 0.86) * (in.look.x * coreMask);
    outCol = vec4f(rgb, in.colour.a * halo) * fade;
    let luma = dot(max(rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    react = clamp(luma / (0.35 + luma), 0.0, 0.96) * fade;
  } else {
    let halo = pow(1.0 - dist, max(in.look.y, 0.05));
    let coreMask = 1.0 - smoothstep(0.0, 0.34, dist);
    let rgb = in.colour.rgb * halo + vec3f(in.look.x * coreMask);
    outCol = vec4f(rgb, in.colour.a * halo) * fade;
    let luma = dot(max(rgb, vec3f(0.0)), vec3f(0.2126, 0.7152, 0.0722));
    react = clamp(max(in.colour.a * halo, luma / (0.45 + luma)), 0.0, 0.94) * fade;
  }
  return CombatShade(outCol, react);
}

struct CombatReactOut {
  @location(0) colour: vec4f,
  @location(1) reactive: vec4f,
}

@fragment fn fs(in: VOut) -> @location(0) vec4f { return evalCombatFs(in).colour; }
@fragment fn fs_react(in: VOut) -> CombatReactOut {
  let s = evalCombatFs(in);
  return CombatReactOut(s.colour, vec4f(s.reactive, 0.0, 0.0, 1.0));
}
`

interface CombatRenderer {
  prepare(to: Target, view: View, data: Float32Array, count: number, time: number): boolean
  record(pass: GPURenderPassEncoder, withReactive?: boolean): void
  draw(encoder: GPUCommandEncoder, to: Target, view: View, data: Float32Array, count: number, time: number): void
  destroy(): void
}

export const COMBAT_TOOLS_WGSL = CODE

async function createCombatRenderer(device: GPUDevice, format: GPUTextureFormat): Promise<CombatRenderer> {
  const module = await shader(device, 'combat-tools', CODE)
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  // Premultiplied: alpha 0 adds light (plasma, tracers, beams), alpha 1 covers (hilt, cable, ball).
  const blend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
  const reactiveBlend: GPUBlendComponent = { srcFactor: 'one', dstFactor: 'one', operation: 'max' }
  const vertex: GPUVertexState = {
    module, entryPoint: 'vs',
    buffers: [{
      arrayStride: PRIM_FLOATS * 4, stepMode: 'instance',
      attributes: [
        { shaderLocation: 0, offset: 0, format: 'float32x4' },
        { shaderLocation: 1, offset: 16, format: 'float32x4' },
        { shaderLocation: 2, offset: 32, format: 'float32x4' },
        { shaderLocation: 3, offset: 48, format: 'float32x4' },
      ],
    }],
  }
  const [pipeline, pipelineReact] = await Promise.all([
    createRenderPipelineAsync(device, {
      label: 'combat-tools',
      layout: pipeLayout,
      vertex,
      fragment: { module, entryPoint: 'fs', targets: [{ format, blend: { color: blend, alpha: blend } }] },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
    createRenderPipelineAsync(device, {
      label: 'combat-tools-react',
      layout: pipeLayout,
      vertex,
      fragment: {
        module, entryPoint: 'fs_react',
        targets: [
          { format, blend: { color: blend, alpha: blend } },
          { format: REACTIVE_FORMAT, blend: { color: reactiveBlend, alpha: reactiveBlend } },
        ],
      },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    }, { warmPhase: 'first5m' }),
  ])
  const uniforms = device.createBuffer({ label: 'combat-tools uniforms', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const u = new Float32Array(16)
  let instances: GPUBuffer | null = null
  let capacity = 0
  let bound: { depth: GPUTextureView; group: GPUBindGroup } | null = null
  let preparedCount = 0
  const self: CombatRenderer = {
    prepare(to, view, data, count, time) {
      preparedCount = 0
      if (count <= 0) return false
      if (count > capacity) {
        instances?.destroy()
        capacity = Math.max(256, 1 << Math.ceil(Math.log2(count)))
        instances = device.createBuffer({ label: 'combat-tools prims', size: capacity * PRIM_FLOATS * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      }
      device.queue.writeBuffer(instances!, 0, data.buffer as ArrayBuffer, data.byteOffset, count * PRIM_FLOATS * 4)
      u[0] = view.right[0]; u[1] = view.right[1]; u[2] = view.right[2]; u[3] = view.tanHalf
      u[4] = view.up[0]; u[5] = view.up[1]; u[6] = view.up[2]; u[7] = to.size[0] / to.size[1]
      u[8] = view.forward[0]; u[9] = view.forward[1]; u[10] = view.forward[2]; u[11] = to.size[0]
      u[12] = to.size[1]; u[13] = ((time % 1024) + 1024) % 1024; u[14] = 0; u[15] = 0
      device.queue.writeBuffer(uniforms, 0, u)
      if (bound?.depth !== to.depth) {
        bound = { depth: to.depth, group: device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: uniforms } }, { binding: 1, resource: to.depth }] }) }
      }
      preparedCount = count
      return true
    },
    record(pass, withReactive = false) {
      if (preparedCount <= 0 || !instances || !bound) return
      pass.setPipeline(withReactive ? pipelineReact : pipeline)
      pass.setBindGroup(0, bound.group)
      pass.setVertexBuffer(0, instances)
      pass.draw(4, preparedCount)
    },
    draw(encoder, to, view, data, count, time) {
      if (!self.prepare(to, view, data, count, time)) return
      // No depth attachment: the scene's depth is read as a texture, as puffs.ts does.
      const pass = encoder.beginRenderPass({ label: 'combat-tools', colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }] })
      pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
      pass.setScissorRect(0, 0, to.size[0], to.size[1])
      self.record(pass)
      pass.end()
    },
    destroy() {
      instances?.destroy()
      uniforms.destroy()
    },
  }
  return self
}
