// Playable tennis court controller, typed core.wasm sports bridge, and deterministic
// 120 Hz / 480 Hz client-server rollback synchronization (#166).
//
// Wraps `engine/core/src/sports.rs`'s `sports_*` exports with safe post-call WASM memory
// reads (never caching `memory.buffer` across calls), drives an ITF-proportioned court
// (`hard`, `clay`, `grass`) coupled to `combatSound`'s modal tennis foley, and reconciles
// lossless 40-byte authoritative snapshots across 4–16+ frame (33–133+ ms) RTT delays.
import type { CombatSound, CourtSurface } from './sound/combat.ts'

export type { CourtSurface }
export type Vec3 = readonly [number, number, number]
export type MutableVec3 = [number, number, number]
/** Unit quaternion stored as `[x, y, z, w]` matching `engine/core/src/sports.rs`. */
export type Quat = readonly [number, number, number, number]
export type CourtSide = 'near' | 'far'

// ── Units, Physics & ITF Court Constants (1 cell = 0.1 m = 10 cm) ───────────

export const CELL_M = 0.1
export const CELLS_PER_M = 10.0
export const GRAVITY_CELLS = 98.0
export const TICK_HZ = 120
export const TICK_DT = 1 / TICK_HZ
export const SUBSTEPS = 4
export const SUBSTEP_DT = TICK_DT / SUBSTEPS
export const BALL_RADIUS_CELLS = 0.335
export const SNAPSHOT_BYTES = 40
/** Number of tick slots stored inside `core.wasm`'s `RollbackRing<16>`. */
export const WASM_ROLLBACK_SLOTS = 16
/** Number of 32-bit words per packed `SportsImpact` record from `sports_impacts_ptr`. */
export const IMPACT_STRIDE = 20

/** FFI return codes for `sports_rollback` (`> 0` is the number of replayed ticks). */
export const ROLLBACK_MATCHED = 0
export const ROLLBACK_OUT_OF_WINDOW = -1
export const ROLLBACK_INVALID_SNAPSHOT = -2
export const ROLLBACK_STALE = -3
export const ROLLBACK_CORRECTED = -4

/** Physical coordinate / velocity / spin bounds accepted by `core.wasm`'s `sports_*` FFI. */
export const MAX_POS_CELLS = 1e6
export const MAX_VEL_CELLS = 1e5
export const MAX_SPIN_RAD = 1e5

export const COURT_SURFACE_CODE: Readonly<Record<CourtSurface, 0 | 1 | 2>> = {
  hard: 0,
  clay: 1,
  grass: 2,
}

export interface CourtSurfaceParams {
  /** Normal coefficient of restitution (`e_n`). */
  readonly eN: number
  /** Sliding Coulomb friction coefficient (`mu`). */
  readonly mu: number
}

export const COURT_SURFACE_PARAMS: Readonly<Record<CourtSurface, CourtSurfaceParams>> = {
  hard: { eN: 0.75, mu: 0.65 },
  clay: { eN: 0.80, mu: 0.85 },
  grass: { eN: 0.68, mu: 0.45 },
}

/** Regulation ITF tennis court dimensions in Voxelwright 10 cm cells. */
export const ITF_COURT = {
  length: 237.7,
  halfLength: 118.85,
  singlesWidth: 82.3,
  singlesHalfWidth: 41.15,
  doublesWidth: 109.7,
  doublesHalfWidth: 54.85,
  serviceLineDist: 64.0,
  netHalfSpan: 64.0,
  netCenterHeight: 9.14,
  netPostHeight: 10.7,
  netTapeRadius: 0.25,
  netMeshHalfThick: 0.05,
} as const

/** Regulation tennis racket head geometry & stringbed response in 10 cm cells. */
export const RACKET_SPEC = {
  semiA: 1.6,
  semiB: 1.25,
  halfThick: 0.08,
  eCenter: 0.45,
  eRim: 0.15,
  muString: 0.35,
} as const

// ── Unit Conversions & Pure Algebraic Vector/Quaternion Helpers ─────────────

export function metersToCells(m: number): number {
  return m * CELLS_PER_M
}

export function cellsToMeters(c: number): number {
  return c * CELL_M
}

export function kmhToCellsPerSec(kmh: number): number {
  return kmh * (CELLS_PER_M / 3.6)
}

export function cellsPerSecToKmh(cps: number): number {
  return cps * (3.6 / CELLS_PER_M)
}

export function rpmToRadSec(rpm: number): number {
  return rpm * ((2 * Math.PI) / 60)
}

export function radSecToRpm(radSec: number): number {
  return radSec * (60 / (2 * Math.PI))
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo
  return v < lo ? lo : v > hi ? hi : v
}

function vecSub(a: Vec3, b: Vec3): MutableVec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function vecDot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function vecCross(a: Vec3, b: Vec3): MutableVec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

function vecLen(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2])
}

function vecNormalizeOr(a: Vec3, fallback: Vec3): MutableVec3 {
  const l = Math.hypot(a[0], a[1], a[2])
  if (l > 1e-6) return [a[0] / l, a[1] / l, a[2] / l]
  return [fallback[0], fallback[1], fallback[2]]
}

export function quatNormalize(q: Quat): [number, number, number, number] {
  const l = Math.hypot(q[0], q[1], q[2], q[3])
  if (l > 1e-6) return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
  return [0, 0, 0, 1]
}

/**
 * Purely algebraic Shepperd's method matching `sports.rs::quat_from_normal`.
 * Local +Z points along `normal`, with local +Y aligned toward `upHint`.
 */
export function quatFromNormal(normal: Vec3, upHint: Vec3 = [0, 1, 0]): [number, number, number, number] {
  const z = vecNormalizeOr(normal, [0, 0, 1])
  let x = vecCross(upHint, z)
  if (vecDot(x, x) < 1e-8) {
    const alt: Vec3 = Math.abs(z[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]
    x = vecCross(alt, z)
  }
  x = vecNormalizeOr(x, [1, 0, 0])
  const y = vecCross(z, x)
  const m00 = x[0], m01 = y[0], m02 = z[0]
  const m10 = x[1], m11 = y[1], m12 = z[1]
  const m20 = x[2], m21 = y[2], m22 = z[2]
  const trace = m00 + m11 + m22
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2
    return quatNormalize([(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s])
  }
  if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    return quatNormalize([0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s])
  }
  if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    return quatNormalize([(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s])
  }
  const s = Math.sqrt(1 + m22 - m00 - m11) * 2
  return quatNormalize([(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s])
}

export interface RacketPose {
  readonly center: Vec3
  readonly quat: Quat
}

/**
 * Swept elliptic racket motion spanning one full outer `1/120 s` simulation tick (`TICK_DT`):
 * `prev` is the pose at `t = 0` and `curr` is the pose at `t = TICK_DT`.
 *
 * `sports.rs` subdivides `prev -> curr` across the 4 × 480 Hz substeps of the tick, so the racket
 * head's linear velocity is `(curr.center - prev.center) / TICK_DT` (`* 120`, NOT `* 480`).
 */
export interface RacketSwing {
  readonly prev: RacketPose
  readonly curr: RacketPose
}

/**
 * Single owner for the tennis court coordinate frame.
 *
 * Shifts all three axes by a whole-cell integer `cellOrigin` so `core.wasm` always simulates near
 * `(0, 0, 0)` with full `f32` precision (even at San Francisco coordinates `z ≈ 664,000`), while
 * keeping voxel boundaries aligned with the solver's 10 cm cell grid when `world_origin` is added
 * back on voxel lookups. Rejects any non-10 cm `cellScale` (e.g. `?fine=1/2`).
 */
export class CourtFrame {
  /** Exact world-space court origin `[centerX, groundY, netZ]` in 10 cm cells (`f64`). */
  readonly origin: MutableVec3
  /** Whole-cell integer origin `[ox, oy, oz]` passed to `core.wasm` via `sports_set_origin`. */
  readonly cellOrigin: [number, number, number]
  /** Sub-cell offset `origin - cellOrigin` in `[-0.5, 0.5]` passed to `sports_set_court`. */
  readonly localOrigin: MutableVec3
  /** Must equal `1` (10 cm cells); `core.wasm`'s sports physics assumes 10 cm cells. */
  readonly cellScale: number

  constructor(origin: Vec3 = [0, 0, 0], cellScale = 1) {
    if (!Number.isFinite(cellScale) || cellScale !== 1) {
      throw new RangeError(
        `Sports physics assumes 10 cm world cells (cellScale = 1); unsupported cellScale=${cellScale} (?fine=1/2 is not supported)`,
      )
    }
    if (!Number.isFinite(origin[0]) || !Number.isFinite(origin[1]) || !Number.isFinite(origin[2])) {
      throw new RangeError(`Court origin must be finite, got [${origin[0]}, ${origin[1]}, ${origin[2]}]`)
    }
    const LIMIT = 1_000_000_000
    if (Math.abs(origin[0]) > LIMIT || Math.abs(origin[1]) > LIMIT || Math.abs(origin[2]) > LIMIT) {
      throw new RangeError(`Court origin exceeds i32 cell bounds: [${origin[0]}, ${origin[1]}, ${origin[2]}]`)
    }
    this.cellScale = 1
    this.origin = [origin[0], origin[1], origin[2]]
    this.cellOrigin = [Math.round(origin[0]) | 0, Math.round(origin[1]) | 0, Math.round(origin[2]) | 0]
    this.localOrigin = [
      origin[0] - this.cellOrigin[0],
      origin[1] - this.cellOrigin[1],
      origin[2] - this.cellOrigin[2],
    ]
  }

  /** Converts world coordinates to `core.wasm`'s court-local frame (all 3 axes shifted by `cellOrigin`). */
  toLocalPos(worldPos: Vec3): MutableVec3 {
    return [
      worldPos[0] - this.cellOrigin[0],
      worldPos[1] - this.cellOrigin[1],
      worldPos[2] - this.cellOrigin[2],
    ]
  }

  /** Converts `core.wasm`'s court-local coordinates back to world space (`f64` exact). */
  toWorldPos(localPos: Vec3): MutableVec3 {
    return [
      localPos[0] + this.cellOrigin[0],
      localPos[1] + this.cellOrigin[1],
      localPos[2] + this.cellOrigin[2],
    ]
  }

  /** Converts `core.wasm`'s court-local coordinates to exact court-centered coordinates (`origin -> [0, 0, 0]`). */
  toCourtPos(localPos: Vec3): MutableVec3 {
    return [
      localPos[0] - this.localOrigin[0],
      localPos[1] - this.localOrigin[1],
      localPos[2] - this.localOrigin[2],
    ]
  }
}

export function racketPoseFromNormal(center: Vec3, normal: Vec3, upHint: Vec3 = [0, 1, 0]): RacketPose {
  return { center: [center[0], center[1], center[2]], quat: quatFromNormal(normal, upHint) }
}

export interface BallState {
  pos: MutableVec3
  vel: MutableVec3
  spin: MutableVec3
}

export interface BallSnapshot extends BallState {
  tick: number
}

// ── 40-Byte Lossless Deterministic Wire Snapshot Codec (Bit-Exact with sports.rs) ────

/**
 * Encodes a `BallSnapshot` into the exact 40-byte little-endian lossless wire layout used by `sports.rs`:
 * - bytes `0..4`: `tick` (`u32`)
 * - bytes `4..16`: `pos[0..3]` (`f32`)
 * - bytes `16..28`: `vel[0..3]` (`f32`)
 * - bytes `28..40`: `spin[0..3]` (`f32`)
 */
export function encodeBallSnapshot(snap: BallSnapshot): Uint8Array {
  const out = new Uint8Array(SNAPSHOT_BYTES)
  const dv = new DataView(out.buffer, out.byteOffset, SNAPSHOT_BYTES)
  dv.setUint32(0, snap.tick >>> 0, true)
  dv.setFloat32(4, snap.pos[0], true)
  dv.setFloat32(8, snap.pos[1], true)
  dv.setFloat32(12, snap.pos[2], true)
  dv.setFloat32(16, snap.vel[0], true)
  dv.setFloat32(20, snap.vel[1], true)
  dv.setFloat32(24, snap.vel[2], true)
  dv.setFloat32(28, snap.spin[0], true)
  dv.setFloat32(32, snap.spin[1], true)
  dv.setFloat32(36, snap.spin[2], true)
  return out
}

/** Decodes a 40-byte lossless `sports.rs` authoritative wire snapshot. */
export function decodeBallSnapshot(bytes: Uint8Array): BallSnapshot {
  if (bytes.byteLength !== SNAPSHOT_BYTES) {
    throw new RangeError(`Expected ${SNAPSHOT_BYTES}-byte sports snapshot, got ${bytes.byteLength}`)
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, SNAPSHOT_BYTES)
  return {
    tick: dv.getUint32(0, true),
    pos: [dv.getFloat32(4, true), dv.getFloat32(8, true), dv.getFloat32(12, true)],
    vel: [dv.getFloat32(16, true), dv.getFloat32(20, true), dv.getFloat32(24, true)],
    spin: [dv.getFloat32(28, true), dv.getFloat32(32, true), dv.getFloat32(36, true)],
  }
}

function snapshotIsValid(snap: BallSnapshot): boolean {
  return (
    Number.isFinite(snap.pos[0]) &&
    Number.isFinite(snap.pos[1]) &&
    Number.isFinite(snap.pos[2]) &&
    Math.abs(snap.pos[0]) <= MAX_POS_CELLS &&
    Math.abs(snap.pos[1]) <= MAX_POS_CELLS &&
    Math.abs(snap.pos[2]) <= MAX_POS_CELLS &&
    Number.isFinite(snap.vel[0]) &&
    Number.isFinite(snap.vel[1]) &&
    Number.isFinite(snap.vel[2]) &&
    Math.abs(snap.vel[0]) <= MAX_VEL_CELLS &&
    Math.abs(snap.vel[1]) <= MAX_VEL_CELLS &&
    Math.abs(snap.vel[2]) <= MAX_VEL_CELLS &&
    Number.isFinite(snap.spin[0]) &&
    Number.isFinite(snap.spin[1]) &&
    Number.isFinite(snap.spin[2]) &&
    Math.abs(snap.spin[0]) <= MAX_SPIN_RAD &&
    Math.abs(snap.spin[1]) <= MAX_SPIN_RAD &&
    Math.abs(snap.spin[2]) <= MAX_SPIN_RAD
  )
}

function snapshotWithin(a: BallSnapshot, b: BallSnapshot, posEps: number, velEps: number, spinEps: number): boolean {
  const dp = vecSub(a.pos, b.pos)
  const dv = vecSub(a.vel, b.vel)
  const dw = vecSub(a.spin, b.spin)
  return (
    vecDot(dp, dp) <= posEps * posEps &&
    vecDot(dv, dv) <= velEps * velEps &&
    vecDot(dw, dw) <= spinEps * spinEps
  )
}

export type SportsImpactKind = 'voxel' | 'court' | 'net-tape' | 'net-mesh' | 'racket'

const IMPACT_KIND_NAMES: readonly SportsImpactKind[] = ['voxel', 'court', 'net-tape', 'net-mesh', 'racket']

/** Exact per-impact record reported by `core.wasm`'s `sports_impacts_ptr` after `sports_step`. */
export interface SportsImpact {
  readonly ballId: number
  readonly tick: number
  readonly kind: SportsImpactKind
  /** Index into the tick's queued inputs (`>= 0` for swept swings, `<= -2` for direct hits as `-idx - 2`, `-1` otherwise). */
  readonly racketIdx: number
  /** Exact surface-projected TOI ball center in court-local cells. */
  readonly pos: MutableVec3
  readonly normal: MutableVec3
  /** Incoming normal closing speed (`-vn`, cells/s). */
  readonly speedIn: number
  /** Post-impulse velocity change magnitude (`|v_after - v_before|`, cells/s). */
  readonly dvMag: number
  /** Normalized elliptical offset on the racket face (`0` = center, `1` = rim). */
  readonly sweetSpotOffset: number
  /** Ball velocity immediately after this impact (cells/s). */
  readonly velAfter: MutableVec3
  /** Ball spin immediately after this impact (rad/s). */
  readonly spinAfter: MutableVec3
}

// ── Typed WASM Bridge (`SportsWasm`) ────────────────────────────────────────

export interface SportsWasmExports {
  readonly memory: WebAssembly.Memory
  sports_reset(): void
  sports_set_origin(ox: number, oy: number, oz: number): void
  sports_set_court(surface: number, groundY: number, netZ: number, enabled: number, netX: number): number
  sports_spawn(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    wx: number,
    wy: number,
    wz: number,
  ): number
  sports_remove(id: number): number
  sports_count(): number
  sports_racket_swing(
    p0x: number,
    p0y: number,
    p0z: number,
    q0x: number,
    q0y: number,
    q0z: number,
    q0w: number,
    p1x: number,
    p1y: number,
    p1z: number,
    q1x: number,
    q1y: number,
    q1z: number,
    q1w: number,
  ): number
  sports_ball_hit(
    id: number,
    vx: number,
    vy: number,
    vz: number,
    wx: number,
    wy: number,
    wz: number,
    sweetSpotOffset: number,
  ): number
  sports_clear_rackets(): void
  sports_step(ticks: number, useWorld: number): number
  sports_impacts_ptr(): number
  sports_impacts_count(): number
  sports_impacts_dropped(): number
  sports_ball_read(id: number): number
  sports_ball_read_ring(id: number, tick: number): number
  sports_ball_shift(id: number, dx: number, dy: number, dz: number): number
  sports_ball_snap(
    id: number,
    snapTick: number,
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    wx: number,
    wy: number,
    wz: number,
    markServerTick: number,
  ): number
  sports_replay_racket_swing(
    p0x: number,
    p0y: number,
    p0z: number,
    q0x: number,
    q0y: number,
    q0z: number,
    q0w: number,
    p1x: number,
    p1y: number,
    p1z: number,
    q1x: number,
    q1y: number,
    q1z: number,
    q1w: number,
  ): number
  sports_replay_ball_hit(
    id: number,
    vx: number,
    vy: number,
    vz: number,
    wx: number,
    wy: number,
    wz: number,
    sweetSpotOffset: number,
  ): number
  sports_ball_replay_step(id: number, recordTick: number, useWorld: number): number
  sports_snapshot_write(id: number): number
  sports_snapshot_room(): number
  sports_rollback(id: number, useWorld: number): number
}

export function hasSportsExports(x: unknown): x is SportsWasmExports {
  const e = x as Partial<SportsWasmExports> | null | undefined
  return (
    !!e &&
    e.memory instanceof WebAssembly.Memory &&
    typeof e.sports_reset === 'function' &&
    typeof e.sports_set_origin === 'function' &&
    typeof e.sports_set_court === 'function' &&
    typeof e.sports_spawn === 'function' &&
    typeof e.sports_remove === 'function' &&
    typeof e.sports_count === 'function' &&
    typeof e.sports_racket_swing === 'function' &&
    typeof e.sports_ball_hit === 'function' &&
    typeof e.sports_clear_rackets === 'function' &&
    typeof e.sports_step === 'function' &&
    typeof e.sports_impacts_ptr === 'function' &&
    typeof e.sports_impacts_count === 'function' &&
    typeof e.sports_impacts_dropped === 'function' &&
    typeof e.sports_ball_read === 'function' &&
    typeof e.sports_ball_read_ring === 'function' &&
    typeof e.sports_ball_shift === 'function' &&
    typeof e.sports_ball_snap === 'function' &&
    typeof e.sports_replay_racket_swing === 'function' &&
    typeof e.sports_replay_ball_hit === 'function' &&
    typeof e.sports_ball_replay_step === 'function' &&
    typeof e.sports_snapshot_write === 'function' &&
    typeof e.sports_snapshot_room === 'function' &&
    typeof e.sports_rollback === 'function'
  )
}

/**
 * Typed wrapper around `core.wasm`'s `sports_*` exports.
 * Always reads `memory.buffer` AFTER every WASM call so memory growth never detaches views.
 */
export class SportsWasm {
  readonly raw: SportsWasmExports
  private currentTick = 0

  constructor(source: SportsWasmExports | WebAssembly.Instance) {
    const exportsObj = source instanceof WebAssembly.Instance ? source.exports : source
    if (!hasSportsExports(exportsObj)) {
      throw new Error('WASM instance is missing required sports_* exports from core.wasm')
    }
    this.raw = exportsObj
  }

  /** Instantiates a fresh independent `SportsWasm` instance from raw `core.wasm` bytes. */
  static async fromBytes(bytes: BufferSource): Promise<SportsWasm> {
    const { instance } = await WebAssembly.instantiate(bytes, {})
    return new SportsWasm(instance)
  }

  /** Wraps an already-instantiated `WebAssembly.Instance`. */
  static fromInstance(instance: WebAssembly.Instance): SportsWasm {
    return new SportsWasm(instance)
  }

  /**
   * Loads a fresh `SportsWasm` instance from `./core.wasm` (works in browsers via `fetch`
   * and in Node via `process.getBuiltinModule('node:fs')` without static Node imports).
   */
  static async load(url: URL | string = new URL('./core.wasm', import.meta.url)): Promise<SportsWasm> {
    const resolved = typeof url === 'string' ? new URL(url, import.meta.url) : url
    const proc = (
      globalThis as unknown as {
        process?: { getBuiltinModule?: (id: string) => Record<string, unknown> }
      }
    ).process
    if (resolved.protocol === 'file:' && typeof proc?.getBuiltinModule === 'function') {
      const fs = proc.getBuiltinModule('node:fs') as { readFileSync(p: URL): Uint8Array }
      const bytes = fs.readFileSync(resolved)
      return SportsWasm.fromBytes(bytes as BufferSource)
    }
    if (typeof WebAssembly.instantiateStreaming === 'function') {
      try {
        const { instance } = await WebAssembly.instantiateStreaming(fetch(resolved), {})
        return new SportsWasm(instance)
      } catch {
        // Fallback when MIME type is not application/wasm.
      }
    }
    const bytes = await (await fetch(resolved)).arrayBuffer()
    return SportsWasm.fromBytes(bytes)
  }

  get tick(): number {
    return this.currentTick
  }

  reset(): void {
    this.raw.sports_reset()
    this.currentTick = 0
  }

  setOrigin(origin: readonly [number, number, number]): void {
    this.raw.sports_set_origin(origin[0] | 0, origin[1] | 0, origin[2] | 0)
  }

  setCourt(surface: CourtSurface | number, groundY: number, netZ: number, enabled = true, netX = 0): boolean {
    const code = typeof surface === 'number' ? surface : COURT_SURFACE_CODE[surface]
    return this.raw.sports_set_court(code >>> 0, groundY, netZ, enabled ? 1 : 0, netX) !== 0
  }

  spawn(pos: Vec3, vel: Vec3, spin: Vec3 = [0, 0, 0]): number {
    return this.raw.sports_spawn(
      pos[0],
      pos[1],
      pos[2],
      vel[0],
      vel[1],
      vel[2],
      spin[0],
      spin[1],
      spin[2],
    ) >>> 0
  }

  remove(id: number): boolean {
    return this.raw.sports_remove(id >>> 0) !== 0
  }

  count(): number {
    return this.raw.sports_count()
  }

  /**
   * Queues a swept elliptic racket motion (`prev` -> `curr` in court-local cells) spanning one
   * full outer `1/120 s` tick (`TICK_DT`), so racket head speed is `(curr.center - prev.center) * 120`.
   */
  racketSwing(prev: RacketPose, curr: RacketPose): boolean {
    return (
      this.raw.sports_racket_swing(
        prev.center[0],
        prev.center[1],
        prev.center[2],
        prev.quat[0],
        prev.quat[1],
        prev.quat[2],
        prev.quat[3],
        curr.center[0],
        curr.center[1],
        curr.center[2],
        curr.quat[0],
        curr.quat[1],
        curr.quat[2],
        curr.quat[3],
      ) !== 0
    )
  }

  /**
   * Queues a direct deterministic velocity/spin strike on ball `id` for the next `step` tick
   * (recorded in `core.wasm`'s rollback ring so replay reproduces the hit bit-for-bit).
   */
  ballHit(id: number, vel: Vec3, spin: Vec3 = [0, 0, 0], sweetSpotOffset = 0): boolean {
    return (
      this.raw.sports_ball_hit(
        id >>> 0,
        vel[0],
        vel[1],
        vel[2],
        spin[0],
        spin[1],
        spin[2],
        sweetSpotOffset,
      ) !== 0
    )
  }

  clearRackets(): void {
    this.raw.sports_clear_rackets()
  }

  step(ticks = 1, useWorld = false): number {
    const nextTick = this.raw.sports_step(ticks >>> 0, useWorld ? 1 : 0) >>> 0
    this.currentTick = nextTick
    return nextTick
  }

  /** Number of real impacts dropped during the last `step()` because the 256-record cap was reached. */
  impactsDropped(): number {
    return this.raw.sports_impacts_dropped() >>> 0
  }

  /** Reads all exact `ImpactEvent`s produced by the last `step()`, reading `memory.buffer` after WASM calls. */
  readImpacts(): SportsImpact[] {
    const n = this.raw.sports_impacts_count()
    if (n <= 0) return []
    const ptr = this.raw.sports_impacts_ptr() >>> 0
    if (!ptr) return []
    const buf = this.raw.memory.buffer
    const u32 = new Uint32Array(buf, ptr, n * IMPACT_STRIDE)
    const i32 = new Int32Array(buf, ptr, n * IMPACT_STRIDE)
    const f32 = new Float32Array(buf, ptr, n * IMPACT_STRIDE)
    const out: SportsImpact[] = []
    for (let k = 0; k < n; k++) {
      const o = k * IMPACT_STRIDE
      const kindCode = u32[o + 2]
      const kind = IMPACT_KIND_NAMES[kindCode] ?? 'voxel'
      out.push({
        ballId: u32[o],
        tick: u32[o + 1],
        kind,
        racketIdx: i32[o + 3],
        pos: [f32[o + 4], f32[o + 5], f32[o + 6]],
        normal: [f32[o + 7], f32[o + 8], f32[o + 9]],
        speedIn: f32[o + 10],
        dvMag: f32[o + 11],
        sweetSpotOffset: f32[o + 12],
        velAfter: [f32[o + 13], f32[o + 14], f32[o + 15]],
        spinAfter: [f32[o + 16], f32[o + 17], f32[o + 18]],
      })
    }
    return out
  }

  /** Reads `[pos, vel, spin]` for `id`, reading `memory.buffer` strictly AFTER the WASM call. */
  readBall(id: number): BallState | null {
    const ptr = this.raw.sports_ball_read(id >>> 0)
    if (!ptr) return null
    const f = new Float32Array(this.raw.memory.buffer, ptr, 9)
    return {
      pos: [f[0], f[1], f[2]],
      vel: [f[3], f[4], f[5]],
      spin: [f[6], f[7], f[8]],
    }
  }

  /** Reads `[pos, vel, spin]` for `id` at `tick` from its native rollback ring, or `null` if absent. */
  readBallAtTick(id: number, tick: number): BallState | null {
    const ptr = this.raw.sports_ball_read_ring(id >>> 0, tick >>> 0)
    if (!ptr) return null
    const f = new Float32Array(this.raw.memory.buffer, ptr, 9)
    return {
      pos: [f[0], f[1], f[2]],
      vel: [f[3], f[4], f[5]],
      spin: [f[6], f[7], f[8]],
    }
  }

  /** Shifts ball `id` and its rollback ring by whole-cell frame delta `[dx, dy, dz]`. */
  shiftBall(id: number, dx: number, dy: number, dz: number): boolean {
    return this.raw.sports_ball_shift(id >>> 0, dx | 0, dy | 0, dz | 0) !== 0
  }

  /** Snaps a single ball `id` and resets only its rollback ring without touching `tick` or other balls. */
  snapBall(
    id: number,
    snapTick: number,
    pos: Vec3,
    vel: Vec3,
    spin: Vec3,
    markServerTick = false,
  ): boolean {
    return (
      this.raw.sports_ball_snap(
        id >>> 0,
        snapTick >>> 0,
        pos[0],
        pos[1],
        pos[2],
        vel[0],
        vel[1],
        vel[2],
        spin[0],
        spin[1],
        spin[2],
        markServerTick ? 1 : 0,
      ) !== 0
    )
  }

  /** Queues a swept racket swing for the next single-ball `replayBallStep` call. */
  replayRacketSwing(prev: RacketPose, curr: RacketPose): boolean {
    return (
      this.raw.sports_replay_racket_swing(
        prev.center[0],
        prev.center[1],
        prev.center[2],
        prev.quat[0],
        prev.quat[1],
        prev.quat[2],
        prev.quat[3],
        curr.center[0],
        curr.center[1],
        curr.center[2],
        curr.quat[0],
        curr.quat[1],
        curr.quat[2],
        curr.quat[3],
      ) !== 0
    )
  }

  /** Queues a direct deterministic strike on ball `id` for the next single-ball `replayBallStep` call. */
  replayBallHit(id: number, vel: Vec3, spin: Vec3 = [0, 0, 0], sweetSpotOffset = 0): boolean {
    return (
      this.raw.sports_replay_ball_hit(
        id >>> 0,
        vel[0],
        vel[1],
        vel[2],
        spin[0],
        spin[1],
        spin[2],
        sweetSpotOffset,
      ) !== 0
    )
  }

  /** Replays one tick on ball `id` only without advancing `SportsWorld::tick` or other balls. */
  replayBallStep(id: number, recordTick: number, useWorld = false): boolean {
    return this.raw.sports_ball_replay_step(id >>> 0, recordTick >>> 0, useWorld ? 1 : 0) !== 0
  }

  /** Encodes ball `id`'s current state into a newly copied 40-byte deterministic wire snapshot. */
  writeSnapshot(id: number): Uint8Array | null {
    const ptr = this.raw.sports_snapshot_write(id >>> 0)
    if (!ptr) return null
    return new Uint8Array(this.raw.memory.buffer, ptr, SNAPSHOT_BYTES).slice()
  }

  /**
   * Copies an incoming 40-byte authoritative snapshot into `sports_snapshot_room()` and calls
   * `sports_rollback`. Returns `0` (`ROLLBACK_MATCHED`), `> 0` (replayed ticks), `-4`
   * (`ROLLBACK_CORRECTED`), `-3` (`ROLLBACK_STALE`), `-2` (`ROLLBACK_INVALID_SNAPSHOT`),
   * or `-1` (`ROLLBACK_OUT_OF_WINDOW`).
   */
  rollback(id: number, snapshotBytes: Uint8Array, useWorld = false): number {
    if (snapshotBytes.byteLength !== SNAPSHOT_BYTES) {
      throw new RangeError(`Expected ${SNAPSHOT_BYTES}-byte snapshot, got ${snapshotBytes.byteLength}`)
    }
    const ptr = this.raw.sports_snapshot_room()
    new Uint8Array(this.raw.memory.buffer, ptr, SNAPSHOT_BYTES).set(snapshotBytes)
    return this.raw.sports_rollback(id >>> 0, useWorld ? 1 : 0)
  }
}

// ── Tennis Audio Hook & Events ──────────────────────────────────────────────

/** Minimal audio interface satisfied directly by `combatSound(...)` from `./sound/combat.ts`. */
export type TennisAudioSink = Pick<CombatSound, 'tennisPop' | 'tennisBounce'> &
  Partial<Pick<CombatSound, 'tennisNet'>>

export type RallyPhase = 'idle' | 'serve' | 'rally' | 'point-over'
export type PointReason = 'double-bounce' | 'out' | 'double-fault' | 'net-fault' | 'own-side' | 'manual'

export interface TennisRacketEvent {
  readonly type: 'racket'
  readonly tick: number
  readonly side: CourtSide
  readonly pos: MutableVec3
  readonly vel: MutableVec3
  readonly spin: MutableVec3
  /** Magnitude of impact velocity change in cells/s. */
  readonly speedCellsPerSec: number
  /** Normalized impact velocity in `[0.08, 1]` passed to `combatSound.tennisPop`. */
  readonly impactVelocity: number
  /** Normalized elliptical radial offset from center (`0` = dead center, `1` = rim). */
  readonly sweetSpotOffset: number
  /** Sweet-spot quality (`1 - sweetSpotOffset`, `1` = dead center, `0` = rim) for `tennisPop`. */
  readonly sweetSpot: number
}

export interface TennisBounceEvent {
  readonly type: 'bounce'
  readonly tick: number
  readonly side: CourtSide
  readonly pos: MutableVec3
  readonly surface: CourtSurface
  /** Incoming downward impact speed in cells/s. */
  readonly speedCellsPerSec: number
  /** Normalized bounce velocity in `[0.08, 1]` passed to `combatSound.tennisBounce`. */
  readonly impactVelocity: number
  readonly inBounds: boolean
  readonly bounceCount: number
}

export interface TennisNetEvent {
  readonly type: 'net'
  readonly tick: number
  readonly part: 'tape' | 'mesh'
  readonly pos: MutableVec3
  readonly speedCellsPerSec: number
  readonly impactVelocity: number
}

export interface TennisFaultEvent {
  readonly type: 'fault'
  readonly tick: number
  readonly server: CourtSide
  readonly faultNumber: 1 | 2
  readonly reason: 'out' | 'net' | 'own-side'
  readonly pos: MutableVec3
}

export interface TennisOutEvent {
  readonly type: 'out'
  readonly tick: number
  readonly side: CourtSide
  readonly pos: MutableVec3
  readonly reason: 'wide' | 'long' | 'short-service'
}

export interface TennisPointEvent {
  readonly type: 'point'
  readonly tick: number
  readonly winner: CourtSide
  readonly reason: PointReason
  readonly gameWon: boolean
  readonly score: TennisScoreSnapshot
}

export type TennisCourtEvent =
  | TennisRacketEvent
  | TennisBounceEvent
  | TennisNetEvent
  | TennisFaultEvent
  | TennisOutEvent
  | TennisPointEvent

export interface TennisScoreSnapshot {
  readonly nearPoints: number
  readonly farPoints: number
  readonly nearGames: number
  readonly farGames: number
  readonly server: CourtSide
  readonly nearDisplay: string
  readonly farDisplay: string
  readonly call: string
  readonly isDeuce: boolean
  readonly advantage: CourtSide | null
  readonly lastGameWinner: CourtSide | null
}

const POINT_LABELS = ['0', '15', '30', '40'] as const

function oppositeSide(side: CourtSide): CourtSide {
  return side === 'near' ? 'far' : 'near'
}

function formatTennisScore(
  nearPoints: number,
  farPoints: number,
  nearGames: number,
  farGames: number,
  server: CourtSide,
  lastGameWinner: CourtSide | null,
): TennisScoreSnapshot {
  let nearDisplay: string
  let farDisplay: string
  let call: string
  let isDeuce = false
  let advantage: CourtSide | null = null

  if (nearPoints >= 3 && farPoints >= 3) {
    if (nearPoints === farPoints) {
      nearDisplay = '40'
      farDisplay = '40'
      call = 'Deuce'
      isDeuce = true
    } else if (nearPoints > farPoints) {
      nearDisplay = 'Ad'
      farDisplay = '40'
      call = 'Ad Near'
      advantage = 'near'
    } else {
      nearDisplay = '40'
      farDisplay = 'Ad'
      call = 'Ad Far'
      advantage = 'far'
    }
  } else {
    nearDisplay = POINT_LABELS[Math.min(3, nearPoints)]
    farDisplay = POINT_LABELS[Math.min(3, farPoints)]
    if (nearPoints === farPoints && nearPoints > 0) {
      call = `${nearDisplay}-All`
    } else {
      call = server === 'near' ? `${nearDisplay}-${farDisplay}` : `${farDisplay}-${nearDisplay}`
    }
  }

  return {
    nearPoints,
    farPoints,
    nearGames,
    farGames,
    server,
    nearDisplay,
    farDisplay,
    call,
    isDeuce,
    advantage,
    lastGameWinner,
  }
}

export interface TennisCourtConfig {
  readonly surface?: CourtSurface
  /** World-space origin `[centerX, groundY, netZ]` in 10 cm cells (default `[0, 0, 0]`). */
  readonly origin?: Vec3
  /** Cell scale relative to 10 cm world cells (must be `1`; `?fine=1/2` is rejected loudly). */
  readonly cellScale?: number
  /** Use doubles sideline width (`109.7` cells) instead of singles (`82.3` cells). Default `false`. */
  readonly doubles?: boolean
  /** Enable swept-sphere collision against `core.wasm`'s 10 cm voxel world. Default `false`. */
  readonly useWorld?: boolean
  /** Optional modal audio controller (`combatSound(...)`) for racket, bounce, and net foley. */
  readonly sound?: TennisAudioSink | null
  /** Optional event listener invoked for every racket, bounce, net, out, fault, and point event. */
  readonly onEvent?: (event: TennisCourtEvent) => void
}

export interface ServeOptions {
  readonly server?: CourtSide
  /** Serve speed in km/h (default `180`). Ignored when explicit `vel` is supplied. */
  readonly speedKmh?: number
  /** Topspin/kick angular velocity in RPM (default `1400`). Ignored when explicit `spin` is supplied. */
  readonly spinRpm?: number
  /** Target lateral coordinate relative to court center in cells (default `0`, down the T). */
  readonly targetX?: number
  /** Target depth past the net inside the service box in cells (default `48`, 4.8 m). */
  readonly targetDepth?: number
  /** Explicit world-space launch position override (cells). */
  readonly pos?: Vec3
  /** Explicit launch velocity override (cells/s). */
  readonly vel?: Vec3
  /** Explicit launch spin override (rad/s). */
  readonly spin?: Vec3
  /** Sweet-spot quality `[0..1]` for the serve contact pop sound (default `0.95`). */
  readonly sweetSpot?: number
}

interface PendingSwing {
  readonly side: CourtSide
  readonly swing: RacketSwing
}

/**
 * Manages an ITF-proportioned in-world tennis court backed by `core.wasm`'s 480 Hz physics:
 * `hard` / `clay` / `grass` presets, player & opponent swept-ellipse rackets, serves,
 * rally scoring (`0/15/30/40/Deuce/Ad/Game`), bounce/net/out detection, and modal foley.
 */
export class TennisCourtController {
  readonly wasm: SportsWasm
  readonly frame: CourtFrame
  readonly origin: MutableVec3
  readonly doubles: boolean
  readonly useWorld: boolean

  private currentSurface: CourtSurface
  private sound: TennisAudioSink | null
  private onEvent: ((event: TennisCourtEvent) => void) | null

  private activeBallId = 0
  private prevState: BallState | null = null
  private currState: BallState | null = null
  private pendingSwings: PendingSwing[] = []
  private pendingHits: CourtSide[] = []
  private inNetContact = false
  private currentPhase: RallyPhase = 'idle'
  private lastHitter: CourtSide = 'near'
  private crossedNet = false
  private bouncesOnSide = 0
  private serveFaults = 0

  private nearPoints = 0
  private farPoints = 0
  private nearGames = 0
  private farGames = 0
  private currentServer: CourtSide = 'near'
  private lastGameWinner: CourtSide | null = null

  constructor(wasm: SportsWasm, config: TennisCourtConfig = {}) {
    this.wasm = wasm
    this.frame = new CourtFrame(config.origin ?? [0, 0, 0], config.cellScale ?? 1)
    this.origin = this.frame.origin
    this.doubles = config.doubles ?? false
    this.useWorld = config.useWorld ?? false
    this.currentSurface = config.surface ?? 'hard'
    this.sound = config.sound ?? null
    this.onEvent = config.onEvent ?? null

    this.applyCourtToWasm()
  }

  private applyCourtToWasm(): void {
    this.wasm.setOrigin(this.frame.cellOrigin)
    this.wasm.setCourt(
      this.currentSurface,
      this.frame.localOrigin[1],
      this.frame.localOrigin[2],
      true,
      this.frame.localOrigin[0],
    )
  }

  get surface(): CourtSurface {
    return this.currentSurface
  }

  get surfaceParams(): CourtSurfaceParams {
    return COURT_SURFACE_PARAMS[this.currentSurface]
  }

  get ballId(): number {
    return this.activeBallId
  }

  get phase(): RallyPhase {
    return this.currentPhase
  }

  get tick(): number {
    return this.wasm.tick
  }

  get activeHalfWidth(): number {
    return this.doubles ? ITF_COURT.doublesHalfWidth : ITF_COURT.singlesHalfWidth
  }

  setSurface(surface: CourtSurface): void {
    this.currentSurface = surface
    this.applyCourtToWasm()
  }

  setSound(sound: TennisAudioSink | null): void {
    this.sound = sound
  }

  setEventListener(listener: ((event: TennisCourtEvent) => void) | null): void {
    this.onEvent = listener
  }

  getScore(): TennisScoreSnapshot {
    return formatTennisScore(
      this.nearPoints,
      this.farPoints,
      this.nearGames,
      this.farGames,
      this.currentServer,
      this.lastGameWinner,
    )
  }

  resetMatch(server: CourtSide = 'near'): void {
    this.wasm.reset()
    this.applyCourtToWasm()
    this.activeBallId = 0
    this.prevState = null
    this.currState = null
    this.pendingSwings.length = 0
    this.pendingHits.length = 0
    this.inNetContact = false
    this.currentPhase = 'idle'
    this.lastHitter = server
    this.crossedNet = false
    this.bouncesOnSide = 0
    this.serveFaults = 0
    this.nearPoints = 0
    this.farPoints = 0
    this.nearGames = 0
    this.farGames = 0
    this.currentServer = server
    this.lastGameWinner = null
  }

  /** Converts a world-space coordinate into `core.wasm`'s court-local frame on all three axes. */
  private toLocalPos(worldPos: Vec3): MutableVec3 {
    return this.frame.toLocalPos(worldPos)
  }

  /** Converts a `core.wasm` court-local coordinate back to world space on all three axes. */
  private toWorldPos(localPos: Vec3): MutableVec3 {
    return this.frame.toWorldPos(localPos)
  }

  /** Reads the active tennis ball in world coordinates, or `null` if no ball is live. */
  readBall(): BallState | null {
    if (!this.activeBallId) return null
    const local = this.wasm.readBall(this.activeBallId)
    if (!local) return null
    return {
      pos: this.toWorldPos(local.pos),
      vel: local.vel,
      spin: local.spin,
    }
  }

  /**
   * Reads the active ball's render-interpolated position in world coordinates between the previous
   * and current 120 Hz physics ticks using accumulator fraction `alpha` in `[0, 1]`.
   */
  readInterpolatedBall(alpha: number): BallState | null {
    if (!this.activeBallId) return null
    const curr = this.currState ?? this.wasm.readBall(this.activeBallId)
    if (!curr) return null
    const prev = this.prevState ?? curr
    const a = clamp(alpha, 0, 1)
    const localPos: MutableVec3 = [
      prev.pos[0] + (curr.pos[0] - prev.pos[0]) * a,
      prev.pos[1] + (curr.pos[1] - prev.pos[1]) * a,
      prev.pos[2] + (curr.pos[2] - prev.pos[2]) * a,
    ]
    return {
      pos: this.toWorldPos(localPos),
      vel: [curr.vel[0], curr.vel[1], curr.vel[2]],
      spin: [curr.spin[0], curr.spin[1], curr.spin[2]],
    }
  }

  /** Spawns a custom ball directly onto the court in world coordinates. */
  spawnBall(pos: Vec3, vel: Vec3, spin: Vec3 = [0, 0, 0], hitter: CourtSide = this.currentServer, phase: RallyPhase = 'rally'): number {
    if (this.activeBallId) {
      this.wasm.remove(this.activeBallId)
    }
    const localPos = this.toLocalPos(pos)
    const id = this.wasm.spawn(localPos, vel, spin)
    this.activeBallId = id
    const initial = id ? this.wasm.readBall(id) : null
    this.prevState = initial
    this.currState = initial
    this.pendingSwings.length = 0
    this.pendingHits.length = 0
    this.inNetContact = false
    this.wasm.clearRackets()
    this.lastHitter = hitter
    this.currentPhase = phase
    this.crossedNet = false
    this.bouncesOnSide = 0
    return id
  }

  /**
   * Launches a serve from `near` or `far` baseline across the net into the opponent's service box,
   * automatically computing initial elevation velocity for speeds from 80 to 240+ km/h unless
   * explicit `vel` is provided.
   */
  serve(opts: ServeOptions = {}): number {
    const server = opts.server ?? this.currentServer
    const dirZ = server === 'near' ? 1 : -1
    const rawSpeedKmh = opts.speedKmh ?? 180
    const speedKmh = Number.isFinite(rawSpeedKmh) && rawSpeedKmh > 0 ? rawSpeedKmh : 180
    const speedCps = kmhToCellsPerSec(speedKmh)

    const defaultPos: MutableVec3 = [
      this.origin[0],
      this.origin[1] + 26.5, // 2.65 m pro serve strike height
      this.origin[2] - dirZ * (ITF_COURT.halfLength - 2.0),
    ]
    const pos: Vec3 = opts.pos ?? defaultPos

    let vel: MutableVec3
    let spin: MutableVec3

    if (opts.vel) {
      vel = [opts.vel[0], opts.vel[1], opts.vel[2]]
      spin = opts.spin ? [opts.spin[0], opts.spin[1], opts.spin[2]] : [0, 0, 0]
    } else {
      const targetX = this.origin[0] + clamp(opts.targetX ?? 0, -ITF_COURT.singlesHalfWidth + 4, ITF_COURT.singlesHalfWidth - 4)
      const targetDepth = clamp(opts.targetDepth ?? 48.0, 20.0, ITF_COURT.serviceLineDist - 4.0)
      const targetZ = this.origin[2] + dirZ * targetDepth
      const dx = targetX - pos[0]
      const dz = targetZ - pos[2]
      const horizDist = Math.hypot(dx, dz)

      // Account for Cross aerodynamic drag (exact 1D drag flight time t(d) = (exp(k*d) - 1) / (k*v0))
      // and Magnus topspin downward dip so serves from 100–240 km/h clear the net and land in the box.
      const rawSpinRpm = opts.spinRpm ?? 1400
      const spinRad = rpmToRadSec(Number.isFinite(rawSpinRpm) ? rawSpinRpm : 1400)
      // Moving along +Z, topspin has +X angular velocity so (w x v).y = -wx * vz < 0 (downward).
      // Moving along -Z, topspin has -X angular velocity so (w x v).y = -wx * vz < 0 (downward).
      const defaultSpinX = dirZ * spinRad
      spin = opts.spin ? [opts.spin[0], opts.spin[1], opts.spin[2]] : [defaultSpinX, 0, 0]

      const aeroK = (0.5 * 1.225 * CELL_M * CELL_M * CELL_M * Math.PI * BALL_RADIUS_CELLS * BALL_RADIUS_CELLS) / 0.057
      const spinMag = Math.abs(spin[0])
      const safeSpeed = Math.max(40, speedCps)
      const spinRatio = (BALL_RADIUS_CELLS * spinMag) / safeSpeed
      const cd = 0.55 + (0.35 * spinRatio) / (1 + spinRatio)
      const cl = spinRatio > 1e-4 ? 1 / (2.02 + 0.98 / spinRatio) : 0
      const dragK = aeroK * cd
      const flightTime = (dist: number) =>
        dragK > 1e-6 ? (Math.exp(Math.min(20, dragK * dist)) - 1) / (dragK * safeSpeed) : dist / safeSpeed

      const tLand = flightTime(horizDist)
      const startH = pos[1] - (this.origin[1] + BALL_RADIUS_CELLS)
      // Average Magnus downward acceleration over the serve flight (topspin pulls down when spin[0] * dirZ > 0).
      const topspinSign = spin[0] * dirZ >= 0 ? 1 : -1
      const magnusDropAccel = topspinSign * 0.72 * aeroK * cl * speedCps * speedCps
      const gEff = Math.max(20, GRAVITY_CELLS + magnusDropAccel)
      const vyLand = tLand > 1e-4 ? (0.5 * gEff * tLand * tLand - startH) / tLand : 0

      // Ensure net clearance above center tape (9.14 + 0.25 + 0.335 + 1.3 margin ≈ 11.0 cells)
      // only when launching from the server's side of the net (guarded against tNet == 0).
      const distToNet = (this.origin[2] - pos[2]) * dirZ
      let vyClearNet = -Infinity
      if (distToNet > 1e-4) {
        const tNet = flightTime(distToNet)
        if (tNet > 1e-4) {
          const minNetY = ITF_COURT.netCenterHeight + ITF_COURT.netTapeRadius + BALL_RADIUS_CELLS + 1.3
          vyClearNet = (minNetY - startH + 0.5 * gEff * tNet * tNet) / tNet
        }
      }
      const maxVy = Math.max(200, speedCps * 0.95)
      const vy = clamp(Math.max(vyLand, vyClearNet), -maxVy, maxVy)

      const horizSpeed = Math.sqrt(Math.max(100, speedCps * speedCps - vy * vy))
      const invDist = horizDist > 1e-4 ? 1 / horizDist : 0
      vel = [dx * invDist * horizSpeed, vy, dz * invDist * horizSpeed]
    }

    const id = this.spawnBall(pos, vel, spin, server, 'serve')

    const sweetSpot = clamp(opts.sweetSpot ?? 0.95, 0, 1)
    const impactVelocity = clamp(vecLen(vel) / 600, 0.08, 1)
    this.sound?.tennisPop({ at: pos, velocity: impactVelocity, sweetSpot })
    this.emit({
      type: 'racket',
      tick: this.wasm.tick,
      side: server,
      pos: [pos[0], pos[1], pos[2]],
      vel: [vel[0], vel[1], vel[2]],
      spin: [spin[0], spin[1], spin[2]],
      speedCellsPerSec: vecLen(vel),
      impactVelocity,
      sweetSpotOffset: 1 - sweetSpot,
      sweetSpot,
    })
    return id
  }

  /**
   * Queues a swept-ellipse racket swing (`prevPose` -> `currPose` in world space) for `side`
   * on the next simulation tick. `prevPose -> currPose` spans one full `1/120 s` tick (`TICK_DT`),
   * so racket head speed is `(currPose.center - prevPose.center) * 120` (NOT `* 480`).
   */
  swingRacket(side: CourtSide, prevPose: RacketPose, currPose: RacketPose): void {
    const localPrev: RacketPose = {
      center: this.toLocalPos(prevPose.center),
      quat: quatNormalize(prevPose.quat),
    }
    const localCurr: RacketPose = {
      center: this.toLocalPos(currPose.center),
      quat: quatNormalize(currPose.quat),
    }
    if (this.wasm.racketSwing(localPrev, localCurr)) {
      this.pendingSwings.push({ side, swing: { prev: localPrev, curr: localCurr } })
    }
  }

  /**
   * Queues a direct deterministic velocity/spin strike on the active ball for `side` on the next
   * simulation tick (used by assisted swings so the outgoing shot matches the trajectory solver
   * exactly and replays identically through the core rollback ring).
   */
  hitBall(side: CourtSide, vel: Vec3, spin: Vec3 = [0, 0, 0], sweetSpotOffset = 0): boolean {
    if (!this.activeBallId) return false
    if (this.wasm.ballHit(this.activeBallId, vel, spin, sweetSpotOffset)) {
      this.pendingHits.push(side)
      return true
    }
    return false
  }

  /**
   * Advances the tennis simulation by `ticks` fixed `1/120 s` ticks (`4` × 480 Hz substeps each),
   * driving racket strikes, court bounces, net contacts, line calls, faults, and scoring directly
   * from `core.wasm`'s exact per-tick `ImpactEvent` buffer.
   */
  step(ticks = 1): TennisCourtEvent[] {
    const events: TennisCourtEvent[] = []
    const count = Math.max(0, ticks | 0)

    for (let i = 0; i < count; i++) {
      const swingsThisTick = i === 0 ? this.pendingSwings.splice(0) : []
      const hitsThisTick = i === 0 ? this.pendingHits.splice(0) : []
      const before = this.activeBallId ? (this.currState ?? this.wasm.readBall(this.activeBallId)) : null
      const tick = this.wasm.step(1, this.useWorld)

      if (!this.activeBallId || !before) continue
      const impacts = this.wasm.readImpacts().filter((imp) => imp.ballId === this.activeBallId)
      const after = this.wasm.readBall(this.activeBallId)
      if (!after) {
        this.activeBallId = 0
        this.prevState = null
        this.currState = null
        continue
      }

      const tickEvents = this.inspectTickImpacts(tick, before, after, swingsThisTick, hitsThisTick, impacts)
      for (const ev of tickEvents) {
        events.push(ev)
        this.emit(ev)
      }
      this.prevState = before
      this.currState = after
    }

    return events
  }

  /** Manually awards a point to `winner`, advancing `0/15/30/40/Deuce/Ad/Game` state. */
  awardPoint(winner: CourtSide, reason: PointReason = 'manual'): TennisPointEvent {
    let gameWon = false
    if (winner === 'near') {
      this.nearPoints += 1
      if (this.nearPoints >= 4 && this.nearPoints - this.farPoints >= 2) {
        this.nearGames += 1
        this.nearPoints = 0
        this.farPoints = 0
        this.lastGameWinner = 'near'
        this.currentServer = oppositeSide(this.currentServer)
        gameWon = true
      }
    } else {
      this.farPoints += 1
      if (this.farPoints >= 4 && this.farPoints - this.nearPoints >= 2) {
        this.farGames += 1
        this.nearPoints = 0
        this.farPoints = 0
        this.lastGameWinner = 'far'
        this.currentServer = oppositeSide(this.currentServer)
        gameWon = true
      }
    }

    this.serveFaults = 0
    this.currentPhase = 'point-over'
    const ev: TennisPointEvent = {
      type: 'point',
      tick: this.wasm.tick,
      winner,
      reason,
      gameWon,
      score: this.getScore(),
    }
    this.emit(ev)
    return ev
  }

  private emit(ev: TennisCourtEvent): void {
    this.onEvent?.(ev)
  }

  private checkNetCrossing(z0: number, z1: number): void {
    if (
      (this.lastHitter === 'near' && z0 <= 0 && z1 > 0) ||
      (this.lastHitter === 'far' && z0 >= 0 && z1 < 0)
    ) {
      this.crossedNet = true
    }
  }

  private inspectTickImpacts(
    tick: number,
    before: BallState,
    after: BallState,
    swings: readonly PendingSwing[],
    hits: readonly CourtSide[],
    impacts: readonly SportsImpact[],
  ): TennisCourtEvent[] {
    const out: TennisCourtEvent[] = []
    let cursorZ = this.frame.toCourtPos(before.pos)[2]

    for (const imp of impacts) {
      const impCourt = this.frame.toCourtPos(imp.pos)
      this.checkNetCrossing(cursorZ, impCourt[2])
      cursorZ = impCourt[2]

      if (imp.kind === 'racket') {
        let side: CourtSide
        if (imp.racketIdx <= -2) {
          const hitIdx = -imp.racketIdx - 2
          side = hitIdx >= 0 && hitIdx < hits.length ? hits[hitIdx] : (hits[0] ?? oppositeSide(this.lastHitter))
        } else {
          const entry =
            imp.racketIdx >= 0 && imp.racketIdx < swings.length
              ? swings[imp.racketIdx]
              : swings[0]
          side = entry ? entry.side : oppositeSide(this.lastHitter)
        }
        const sweetSpotOffset = clamp(imp.sweetSpotOffset, 0, 1)
        const sweetSpot = 1 - sweetSpotOffset
        const speedCellsPerSec = imp.dvMag
        const impactVelocity = clamp(speedCellsPerSec / 600, 0.08, 1)
        const worldPos = this.toWorldPos(imp.pos)
        this.sound?.tennisPop({ at: worldPos, velocity: impactVelocity, sweetSpot })
        out.push({
          type: 'racket',
          tick: imp.tick,
          side,
          pos: worldPos,
          vel: [imp.velAfter[0], imp.velAfter[1], imp.velAfter[2]],
          spin: [imp.spinAfter[0], imp.spinAfter[1], imp.spinAfter[2]],
          speedCellsPerSec,
          impactVelocity,
          sweetSpotOffset,
          sweetSpot,
        })
        this.lastHitter = side
        this.crossedNet = false
        this.bouncesOnSide = 0
        this.inNetContact = false
        if (this.currentPhase === 'serve' || this.currentPhase === 'idle') {
          this.currentPhase = 'rally'
        }
        continue
      }

      if (imp.kind === 'net-tape' || imp.kind === 'net-mesh') {
        // Emit one event and one sound per contact with the net; same-tick sub-contacts and
        // resting/rolling contact do not re-fire until the ball physically separates into free flight.
        if (!this.inNetContact) {
          this.inNetContact = true
          const part: 'tape' | 'mesh' = imp.kind === 'net-tape' ? 'tape' : 'mesh'
          const speed = imp.speedIn
          const impactVelocity = clamp(speed / 400, 0.08, 1)
          const worldPos = this.toWorldPos(imp.pos)
          this.sound?.tennisNet?.({ at: worldPos, velocity: impactVelocity })
          out.push({
            type: 'net',
            tick: imp.tick,
            part,
            pos: worldPos,
            speedCellsPerSec: speed,
            impactVelocity,
          })
        }
        continue
      }

      const isCourtBounce =
        imp.kind === 'court' || (this.useWorld && imp.kind === 'voxel' && imp.normal[1] > 0.7)
      // Match sports.rs micro-bounce suppression threshold (0.5 cells/s) so rolling balls do not fire bounces.
      if (isCourtBounce && imp.speedIn >= 0.5) {
        const bounceWorld = this.toWorldPos(imp.pos)
        const bounceSide: CourtSide = impCourt[2] < 0 ? 'near' : 'far'
        const speedIn = imp.speedIn
        const impactVelocity = clamp(speedIn / 180, 0.08, 1)

        const distFromNet = Math.abs(impCourt[2])
        const absX = Math.abs(impCourt[0])
        const onOpponentSide = bounceSide !== this.lastHitter

        let inBounds = false
        let outReason: 'wide' | 'long' | 'short-service' = 'long'
        if (this.currentPhase === 'serve') {
          const withinW = absX <= ITF_COURT.singlesHalfWidth + BALL_RADIUS_CELLS
          const withinD = distFromNet <= ITF_COURT.serviceLineDist + BALL_RADIUS_CELLS
          inBounds = onOpponentSide && withinW && withinD
          if (!withinW) outReason = 'wide'
          else if (!withinD) outReason = 'long'
          else outReason = 'short-service'
        } else {
          const withinW = absX <= this.activeHalfWidth + BALL_RADIUS_CELLS
          const withinD = distFromNet <= ITF_COURT.halfLength + BALL_RADIUS_CELLS
          inBounds = onOpponentSide && withinW && withinD
          if (!withinW) outReason = 'wide'
        }

        if (onOpponentSide) {
          this.bouncesOnSide += 1
        }
        const bounceCount = onOpponentSide ? this.bouncesOnSide : 1

        this.sound?.tennisBounce({
          at: bounceWorld,
          surface: this.currentSurface,
          velocity: impactVelocity,
        })
        out.push({
          type: 'bounce',
          tick: imp.tick,
          side: bounceSide,
          pos: bounceWorld,
          surface: this.currentSurface,
          speedCellsPerSec: speedIn,
          impactVelocity,
          inBounds,
          bounceCount,
        })

        // Apply tennis scoring rules if point is still live.
        if (this.currentPhase === 'serve' || this.currentPhase === 'rally') {
          if (!onOpponentSide && !this.crossedNet) {
            if (this.currentPhase === 'serve') {
              this.handleServeFault(imp.tick, 'own-side', bounceWorld, out)
            } else {
              out.push(this.recordPointInternal(imp.tick, oppositeSide(this.lastHitter), 'own-side'))
            }
          } else if (bounceCount === 1 && !inBounds) {
            out.push({ type: 'out', tick: imp.tick, side: bounceSide, pos: bounceWorld, reason: outReason })
            if (this.currentPhase === 'serve') {
              this.handleServeFault(imp.tick, 'out', bounceWorld, out)
            } else {
              out.push(this.recordPointInternal(imp.tick, oppositeSide(this.lastHitter), 'out'))
            }
          } else if (bounceCount === 1 && inBounds) {
            if (this.currentPhase === 'serve') {
              this.currentPhase = 'rally'
              this.serveFaults = 0
            }
          } else if (bounceCount >= 2) {
            out.push(this.recordPointInternal(imp.tick, this.lastHitter, 'double-bounce'))
          }
        }
      }
    }

    const afterCourt = this.frame.toCourtPos(after.pos)
    this.checkNetCrossing(cursorZ, afterCourt[2])
    if (this.inNetContact) {
      // Clear the latch once the ball separates by > 1.5 mm from both the tape capsule and the
      // mesh slab so genuine airborne tape bounces each emit an event while resting/rolling stays quiet.
      const netSep = 0.015
      const tapeR = ITF_COURT.netTapeRadius + BALL_RADIUS_CELLS
      const meshR = ITF_COURT.netMeshHalfThick + BALL_RADIUS_CELLS
      const absX = Math.abs(afterCourt[0])
      const absZ = Math.abs(afterCourt[2])
      const sideFrac = Math.min(1, absX / ITF_COURT.netHalfSpan)
      const netTopY =
        ITF_COURT.netCenterHeight + (ITF_COURT.netPostHeight - ITF_COURT.netCenterHeight) * sideFrac
      const tapeClear = Math.hypot(afterCourt[1] - netTopY, absZ) - tapeR
      const meshClear =
        afterCourt[1] <= netTopY
          ? Math.max(absZ - meshR, absX - (ITF_COURT.netHalfSpan + BALL_RADIUS_CELLS))
          : Math.max(afterCourt[1] - netTopY, absZ - meshR)
      if (
        absX > ITF_COURT.netHalfSpan + tapeR + netSep ||
        (tapeClear > netSep && meshClear > netSep)
      ) {
        this.inNetContact = false
      }
    }

    // Out-of-bounds flight escape check:
    // - Before the first bounce (`bouncesOnSide === 0`), sailing past the court fence is Out.
    // - After a legal in-bounds first bounce (`bouncesOnSide >= 1`), letting the ball fly past
    //   the back fence unreturned is a winner (ace / unreturned) for `lastHitter`.
    if (this.currentPhase === 'serve' || this.currentPhase === 'rally') {
      const farLong = Math.abs(afterCourt[2]) > ITF_COURT.halfLength + 60
      const farWide = Math.abs(afterCourt[0]) > ITF_COURT.doublesHalfWidth + 60
      if (this.bouncesOnSide === 0 && (farLong || farWide)) {
        const worldPos = this.toWorldPos(after.pos)
        const side: CourtSide = afterCourt[2] < 0 ? 'near' : 'far'
        out.push({
          type: 'out',
          tick,
          side,
          pos: worldPos,
          reason: farWide ? 'wide' : 'long',
        })
        if (this.currentPhase === 'serve') {
          this.handleServeFault(tick, 'out', worldPos, out)
        } else {
          out.push(this.recordPointInternal(tick, oppositeSide(this.lastHitter), 'out'))
        }
      }
    }

    return out
  }

  private handleServeFault(
    tick: number,
    reason: 'out' | 'net' | 'own-side',
    pos: MutableVec3,
    out: TennisCourtEvent[],
  ): void {
    this.serveFaults += 1
    const faultNumber: 1 | 2 = this.serveFaults >= 2 ? 2 : 1
    out.push({
      type: 'fault',
      tick,
      server: this.currentServer,
      faultNumber,
      reason,
      pos,
    })
    if (faultNumber === 2) {
      out.push(this.recordPointInternal(tick, oppositeSide(this.currentServer), 'double-fault'))
    } else {
      this.currentPhase = 'idle'
    }
  }

  private recordPointInternal(tick: number, winner: CourtSide, reason: PointReason): TennisPointEvent {
    let gameWon = false
    if (winner === 'near') {
      this.nearPoints += 1
      if (this.nearPoints >= 4 && this.nearPoints - this.farPoints >= 2) {
        this.nearGames += 1
        this.nearPoints = 0
        this.farPoints = 0
        this.lastGameWinner = 'near'
        this.currentServer = oppositeSide(this.currentServer)
        gameWon = true
      }
    } else {
      this.farPoints += 1
      if (this.farPoints >= 4 && this.farPoints - this.nearPoints >= 2) {
        this.farGames += 1
        this.nearPoints = 0
        this.farPoints = 0
        this.lastGameWinner = 'far'
        this.currentServer = oppositeSide(this.currentServer)
        gameWon = true
      }
    }
    this.serveFaults = 0
    this.currentPhase = 'point-over'
    return {
      type: 'point',
      tick,
      winner,
      reason,
      gameWon,
      score: this.getScore(),
    }
  }
}

// ── Deterministic 120 Hz Client Prediction & Rollback Reconciliation ────────

export interface StampedRacketInput {
  readonly tick: number
  readonly swing: RacketSwing
}

export interface BallHitInput {
  readonly vel: Vec3
  readonly spin: Vec3
  readonly sweetSpotOffset?: number
}

export interface StampedBallHit {
  readonly tick: number
  readonly hit: BallHitInput
}

export interface RollbackClientConfig {
  readonly surface?: CourtSurface
  /** World-space origin `[centerX, groundY, netZ]` in 10 cm cells (overrides `groundY`/`netZ` when provided). */
  readonly origin?: Vec3
  readonly groundY?: number
  readonly netZ?: number
  /** Cell scale relative to 10 cm world cells (must be `1`; `?fine=1/2` is rejected loudly). */
  readonly cellScale?: number
  readonly courtEnabled?: boolean
  readonly useWorld?: boolean
  /** Maximum local ticks of input history retained for extended >15-tick RTT fallbacks (default `64`). */
  readonly maxHistoryTicks?: number
}

export type RollbackStatus =
  | 'matched'
  | 'corrected'
  | 'replayed'
  | 'snapped'
  | 'stale'
  | 'out-of-window'
  | 'invalid-snapshot'

export interface RollbackReconcileResult {
  readonly status: RollbackStatus
  readonly serverTick: number
  readonly clientTick: number
  readonly replayedTicks: number
  /** Used the native in-WASM `sports_rollback` path (`true`) vs extended history rewind/snap (`false`). */
  readonly usedWasmRollback: boolean
  readonly posCorrection: number
  readonly state: BallState | null
}

export interface RollbackStats {
  readonly reconciliations: number
  readonly matches: number
  readonly corrected: number
  readonly replays: number
  readonly snapped: number
  readonly stale: number
  readonly outOfWindow: number
  readonly lastReplayedTicks: number
  readonly lastPosCorrection: number
  readonly maxPosCorrection: number
}

/**
 * Deterministic 120 Hz client-prediction & rollback bridge sharing `CourtFrame` with `TennisCourtController`.
 *
 * - Public `spawnBall` / `predictTick` / `advanceTime` / `readBall` / `readInterpolatedBall` use world
 *   coordinates shifted into the court-local frame (`CourtFrame`) for full `f32` precision at city scale.
 * - Wire snapshots (`encodeSnapshot` / `reconcile`) and `outgoingInput` use the shared court-local frame
 *   so 40-byte lossless `f32` wire positions never quantize at San Francisco coordinates.
 * - Reconciles late 40-byte authoritative snapshots (`4–16+` frames / `33–133+` ms RTT) via `sports_rollback`
 *   (0..15 ticks) with per-ball compare-before-replay fallback (never resetting a shared `SportsWasm`) and
 *   hard-snap recovery when the server jumps ahead after a client hitch.
 */
export class DeterministicRollbackClient {
  readonly wasm: SportsWasm
  readonly maxHistoryTicks: number
  frame: CourtFrame

  private surface: CourtSurface
  private courtEnabled: boolean
  private useWorld: boolean

  private activeBallId = 0
  private logicalTick = 0
  private spawnTick = 0
  private tickOffset = 0
  private accumulator = 0
  private snappedSinceAdvanceTicks = 0
  private lastServerTick: number | null = null
  private prevLocalState: BallState | null = null
  private currLocalState: BallState | null = null
  private readonly pendingAdvanceSwings: RacketSwing[] = []
  private readonly pendingAdvanceHits: BallHitInput[] = []
  private readonly inputHistory = new Map<number, RacketSwing[]>()
  private readonly hitHistory = new Map<number, BallHitInput[]>()
  private readonly stateHistory = new Map<number, BallSnapshot>()

  private reconciliations = 0
  private matches = 0
  private corrected = 0
  private replays = 0
  private snapped = 0
  private stale = 0
  private outOfWindow = 0
  private lastReplayedTicks = 0
  private lastPosCorrection = 0
  private maxPosCorrection = 0

  constructor(wasm: SportsWasm, config: RollbackClientConfig = {}) {
    this.wasm = wasm
    this.surface = config.surface ?? 'hard'
    const origin: Vec3 = config.origin ?? [0, config.groundY ?? 0, config.netZ ?? 0]
    this.frame = new CourtFrame(origin, config.cellScale ?? 1)
    this.courtEnabled = config.courtEnabled ?? true
    this.useWorld = config.useWorld ?? false
    this.maxHistoryTicks = Math.max(WASM_ROLLBACK_SLOTS, config.maxHistoryTicks ?? 64)

    this.applyCourtToWasm()
  }

  private applyCourtToWasm(): void {
    this.wasm.setOrigin(this.frame.cellOrigin)
    this.wasm.setCourt(
      this.surface,
      this.frame.localOrigin[1],
      this.frame.localOrigin[2],
      this.courtEnabled,
      this.frame.localOrigin[0],
    )
  }

  get tick(): number {
    return this.logicalTick
  }

  get ballId(): number {
    return this.activeBallId
  }

  get origin(): MutableVec3 {
    return this.frame.origin
  }

  configureCourt(surface: CourtSurface, groundY: number, netZ: number, enabled = true, origin?: Vec3): void {
    const oldOrigin = this.frame.cellOrigin
    const nextFrame = new CourtFrame(origin ?? [this.frame.origin[0], groundY, netZ], 1)
    const dx = oldOrigin[0] - nextFrame.cellOrigin[0]
    const dy = oldOrigin[1] - nextFrame.cellOrigin[1]
    const dz = oldOrigin[2] - nextFrame.cellOrigin[2]
    const movedFrame = dx !== 0 || dy !== 0 || dz !== 0
    if (movedFrame && this.activeBallId) {
      if (!this.wasm.shiftBall(this.activeBallId, dx, dy, dz)) {
        throw new RangeError(`configureCourt shift [${dx}, ${dy}, ${dz}] moved active ball out of bounds`)
      }
    }
    this.surface = surface
    this.frame = nextFrame
    this.courtEnabled = enabled
    this.applyCourtToWasm()
    if (movedFrame) {
      const shiftPos = (p: MutableVec3) => {
        p[0] += dx
        p[1] += dy
        p[2] += dz
      }
      if (this.prevLocalState) shiftPos(this.prevLocalState.pos)
      if (this.currLocalState && this.currLocalState !== this.prevLocalState) shiftPos(this.currLocalState.pos)
      for (const snap of this.stateHistory.values()) shiftPos(snap.pos)
      for (const swings of this.inputHistory.values()) {
        for (const sw of swings) {
          const prevC = sw.prev.center as MutableVec3
          const currC = sw.curr.center as MutableVec3
          shiftPos(prevC)
          shiftPos(currC)
        }
      }
    }
  }

  private toLocalSwing(worldSwing: RacketSwing): RacketSwing {
    return {
      prev: {
        center: this.frame.toLocalPos(worldSwing.prev.center),
        quat: quatNormalize(worldSwing.prev.quat),
      },
      curr: {
        center: this.frame.toLocalPos(worldSwing.curr.center),
        quat: quatNormalize(worldSwing.curr.quat),
      },
    }
  }

  /**
   * Spawns (or replaces) ONLY this client's tracked tennis ball at `startTick` in world coordinates
   * without resetting a shared `SportsWasm` instance.
   */
  spawnBall(pos: Vec3, vel: Vec3, spin: Vec3 = [0, 0, 0], startTick = 0): number {
    if (this.activeBallId) {
      this.wasm.remove(this.activeBallId)
    }
    this.applyCourtToWasm()
    const localPos = this.frame.toLocalPos(pos)
    this.activeBallId = this.wasm.spawn(localPos, vel, spin)
    this.logicalTick = startTick >>> 0
    this.spawnTick = this.logicalTick
    this.tickOffset = this.logicalTick - this.wasm.tick
    this.accumulator = 0
    this.snappedSinceAdvanceTicks = 0
    this.lastServerTick = null
    this.pendingAdvanceSwings.length = 0
    this.pendingAdvanceHits.length = 0
    this.inputHistory.clear()
    this.hitHistory.clear()
    this.stateHistory.clear()
    const initLocal = this.activeBallId ? this.wasm.readBall(this.activeBallId) : null
    this.prevLocalState = initLocal
    this.currLocalState = initLocal
    if (initLocal) {
      this.stateHistory.set(this.logicalTick, {
        tick: this.logicalTick,
        pos: [...initLocal.pos],
        vel: [...initLocal.vel],
        spin: [...initLocal.spin],
      })
    }
    return this.activeBallId
  }

  /**
   * Steps local prediction forward by exactly one `1/120 s` tick (`4 × 480 Hz` substeps).
   * Applies any swings or direct assisted hits deferred from zero-tick `advanceTime` frames plus
   * optional `localSwing` / `localHit`, stamps each with the resulting `tick`, records them in
   * history, and returns them in court-local coordinates for the server.
   */
  predictTick(
    localSwing?: RacketSwing | null,
    localHit?: BallHitInput | null,
  ): {
    readonly tick: number
    readonly state: BallState | null
    readonly outgoingInput: StampedRacketInput | null
    readonly outgoingInputs: StampedRacketInput[]
    readonly outgoingHit: StampedBallHit | null
    readonly outgoingHits: StampedBallHit[]
  } {
    this.snappedSinceAdvanceTicks = 0
    const nextTick = (this.logicalTick + 1) >>> 0
    const worldSwings = this.pendingAdvanceSwings.splice(0)
    if (localSwing) worldSwings.push(localSwing)
    const pendingHits = this.pendingAdvanceHits.splice(0)
    if (localHit) pendingHits.push(localHit)

    const outgoingInputs: StampedRacketInput[] = []
    const localSwings: RacketSwing[] = []
    for (const sw of worldSwings) {
      const normalized = this.toLocalSwing(sw)
      if (this.wasm.racketSwing(normalized.prev, normalized.curr)) {
        localSwings.push(normalized)
        outgoingInputs.push({ tick: nextTick, swing: normalized })
      }
    }
    if (localSwings.length > 0) {
      this.inputHistory.set(nextTick, localSwings)
    }

    const outgoingHits: StampedBallHit[] = []
    const localHits: BallHitInput[] = []
    if (this.activeBallId) {
      for (const hit of pendingHits) {
        const normalized: BallHitInput = {
          vel: [hit.vel[0], hit.vel[1], hit.vel[2]],
          spin: [hit.spin[0], hit.spin[1], hit.spin[2]],
          sweetSpotOffset: hit.sweetSpotOffset ?? 0,
        }
        if (this.wasm.ballHit(this.activeBallId, normalized.vel, normalized.spin, normalized.sweetSpotOffset)) {
          localHits.push(normalized)
          outgoingHits.push({ tick: nextTick, hit: normalized })
        }
      }
    }
    if (localHits.length > 0) {
      this.hitHistory.set(nextTick, localHits)
    }

    const beforeLocal = this.activeBallId ? (this.currLocalState ?? this.wasm.readBall(this.activeBallId)) : null
    const wasmTick = this.wasm.step(1, this.useWorld)
    this.logicalTick = (this.tickOffset + wasmTick) >>> 0

    const afterLocal = this.activeBallId ? this.wasm.readBall(this.activeBallId) : null
    this.prevLocalState = beforeLocal
    this.currLocalState = afterLocal
    if (afterLocal) {
      this.stateHistory.set(this.logicalTick, {
        tick: this.logicalTick,
        pos: [...afterLocal.pos],
        vel: [...afterLocal.vel],
        spin: [...afterLocal.spin],
      })
    }
    this.pruneHistory()

    return {
      tick: this.logicalTick,
      state: afterLocal
        ? { pos: this.frame.toWorldPos(afterLocal.pos), vel: afterLocal.vel, spin: afterLocal.spin }
        : null,
      outgoingInput: outgoingInputs[0] ?? null,
      outgoingInputs,
      outgoingHit: outgoingHits[0] ?? null,
      outgoingHits,
    }
  }

  /**
   * Fixed-timestep `120 Hz` accumulator for real-time browser frame loops.
   * Retains `pendingSwing` / `pendingHit` across frames that step zero ticks (e.g. 144/240 Hz
   * displays) until the next tick actually steps, and returns the render interpolation fraction
   * `alpha` in `[0, 1]`.
   */
  advanceTime(
    dtSeconds: number,
    pendingSwing?: RacketSwing | null,
    pendingHit?: BallHitInput | null,
  ): {
    readonly ticksStepped: number
    readonly tick: number
    readonly alpha: number
    readonly state: BallState | null
    readonly outgoingInputs: StampedRacketInput[]
    readonly outgoingHits: StampedBallHit[]
  } {
    if (pendingSwing) {
      this.pendingAdvanceSwings.push(pendingSwing)
    }
    if (pendingHit) {
      this.pendingAdvanceHits.push(pendingHit)
    }
    const rawDt = Number.isFinite(dtSeconds) ? Math.max(0, dtSeconds) : 0
    const snapped = this.snappedSinceAdvanceTicks
    this.snappedSinceAdvanceTicks = 0
    // Hard snaps during a hitch already advanced logicalTick across wall time that dtSeconds also
    // includes; subtract that snapped interval so the hitch is not counted twice while preserving
    // normal progress (up to TICK_DT) on frames immediately following a snap.
    const adjustedDt = snapped > 0 ? Math.max(Math.min(rawDt, TICK_DT), rawDt - snapped * TICK_DT) : rawDt
    const dt = clamp(adjustedDt, 0, 0.25)
    this.accumulator += dt
    const outgoingInputs: StampedRacketInput[] = []
    const outgoingHits: StampedBallHit[] = []
    let ticksStepped = 0

    while (this.accumulator + 1e-9 >= TICK_DT) {
      this.accumulator -= TICK_DT
      const stepRes = this.predictTick()
      ticksStepped += 1
      for (const inp of stepRes.outgoingInputs) outgoingInputs.push(inp)
      for (const hit of stepRes.outgoingHits) outgoingHits.push(hit)
    }

    return {
      ticksStepped,
      tick: this.logicalTick,
      alpha: clamp(this.accumulator / TICK_DT, 0, 1),
      state: this.readBall(),
      outgoingInputs,
      outgoingHits,
    }
  }

  /** Reads current locally predicted ball state in world coordinates. */
  readBall(): BallState | null {
    if (!this.activeBallId) return null
    const local = this.wasm.readBall(this.activeBallId)
    if (!local) return null
    return {
      pos: this.frame.toWorldPos(local.pos),
      vel: local.vel,
      spin: local.spin,
    }
  }

  /**
   * Reads render-interpolated ball state in world coordinates between the previous and current
   * 120 Hz ticks using `alpha` from `advanceTime()`.
   */
  readInterpolatedBall(alpha: number): BallState | null {
    if (!this.activeBallId) return null
    const curr = this.currLocalState ?? this.wasm.readBall(this.activeBallId)
    if (!curr) return null
    const prev = this.prevLocalState ?? curr
    const a = clamp(alpha, 0, 1)
    const localPos: MutableVec3 = [
      prev.pos[0] + (curr.pos[0] - prev.pos[0]) * a,
      prev.pos[1] + (curr.pos[1] - prev.pos[1]) * a,
      prev.pos[2] + (curr.pos[2] - prev.pos[2]) * a,
    ]
    return {
      pos: this.frame.toWorldPos(localPos),
      vel: [curr.vel[0], curr.vel[1], curr.vel[2]],
      spin: [curr.spin[0], curr.spin[1], curr.spin[2]],
    }
  }

  /** Encodes the current ball state into a 40-byte court-local `sports.rs` wire snapshot with logical `tick`. */
  encodeSnapshot(): Uint8Array | null {
    if (!this.activeBallId) return null
    const bytes = this.wasm.writeSnapshot(this.activeBallId)
    if (!bytes) return null
    if (this.tickOffset !== 0) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, SNAPSHOT_BYTES)
      dv.setUint32(0, this.logicalTick >>> 0, true)
    }
    return bytes
  }

  /**
   * Reconciles a late 40-byte authoritative court-local server snapshot against local prediction history.
   * - Ignores invalid (non-finite / out-of-range) snapshots and stale snapshots (`serverTick <= lastServerTick`).
   * - Hard-snaps when the server is ahead after a hitch (`serverTick > logicalTick`).
   * - Uses `core.wasm`'s native `sports_rollback` for `0..15` tick RTTs (0–125 ms).
   * - For `16..maxHistoryTicks` RTTs, compares against predicted history first and replays ONLY this
   *   client's ball without resetting a shared `SportsWasm` instance.
   */
  reconcile(serverSnapshotBytes: Uint8Array): RollbackReconcileResult {
    this.reconciliations += 1
    if (!this.activeBallId || serverSnapshotBytes.byteLength !== SNAPSHOT_BYTES) {
      return {
        status: 'invalid-snapshot',
        serverTick: 0,
        clientTick: this.logicalTick,
        replayedTicks: 0,
        usedWasmRollback: false,
        posCorrection: 0,
        state: this.readBall(),
      }
    }

    const serverSnap = decodeBallSnapshot(serverSnapshotBytes)
    if (!snapshotIsValid(serverSnap)) {
      return {
        status: 'invalid-snapshot',
        serverTick: serverSnap.tick,
        clientTick: this.logicalTick,
        replayedTicks: 0,
        usedWasmRollback: false,
        posCorrection: 0,
        state: this.readBall(),
      }
    }

    const serverTick = serverSnap.tick
    const before = this.readBall()

    // Ignore snapshots from before this ball was spawned or at/before the last applied server tick.
    if (serverTick < this.spawnTick || (this.lastServerTick !== null && serverTick <= this.lastServerTick)) {
      this.stale += 1
      return {
        status: 'stale',
        serverTick,
        clientTick: this.logicalTick,
        replayedTicks: 0,
        usedWasmRollback: false,
        posCorrection: 0,
        state: before,
      }
    }

    // Server jumped ahead of client (e.g. after a tab hitch): hard-snap ONLY this ball and resync clock.
    if (serverTick > this.logicalTick) {
      const snappedOk = this.wasm.snapBall(
        this.activeBallId,
        this.wasm.tick,
        serverSnap.pos,
        serverSnap.vel,
        serverSnap.spin,
        true,
      )
      if (!snappedOk) {
        return {
          status: 'invalid-snapshot',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: false,
          posCorrection: 0,
          state: before,
        }
      }
      this.snappedSinceAdvanceTicks += serverTick - this.logicalTick
      this.logicalTick = serverTick
      this.tickOffset = serverTick - this.wasm.tick
      this.lastServerTick = serverTick
      this.accumulator = 0
      this.inputHistory.clear()
      this.hitHistory.clear()
      this.stateHistory.clear()
      this.stateHistory.set(serverTick, {
        tick: serverTick,
        pos: [...serverSnap.pos],
        vel: [...serverSnap.vel],
        spin: [...serverSnap.spin],
      })
      const afterLocal = this.wasm.readBall(this.activeBallId)
      this.prevLocalState = afterLocal
      this.currLocalState = afterLocal
      const after = afterLocal
        ? { pos: this.frame.toWorldPos(afterLocal.pos), vel: afterLocal.vel, spin: afterLocal.spin }
        : null
      const posCorrection = before && after ? vecLen(vecSub(after.pos, before.pos)) : 0
      this.snapped += 1
      this.lastReplayedTicks = 0
      this.lastPosCorrection = posCorrection
      if (posCorrection > this.maxPosCorrection) this.maxPosCorrection = posCorrection
      return {
        status: 'snapped',
        serverTick,
        clientTick: this.logicalTick,
        replayedTicks: 0,
        usedWasmRollback: false,
        posCorrection,
        state: after,
      }
    }

    const span = this.logicalTick - serverTick

    // Fast path: inside `core.wasm`'s native 16-slot RollbackRing (`0 <= span < 16`, up to 125 ms RTT).
    const wasmServerTick = serverTick - this.tickOffset
    if (span < WASM_ROLLBACK_SLOTS && wasmServerTick >= 0) {
      let wire = serverSnapshotBytes
      if (this.tickOffset !== 0) {
        wire = serverSnapshotBytes.slice()
        const dv = new DataView(wire.buffer, wire.byteOffset, SNAPSHOT_BYTES)
        dv.setUint32(0, wasmServerTick >>> 0, true)
      }
      const rc = this.wasm.rollback(this.activeBallId, wire, this.useWorld)
      if (rc === ROLLBACK_INVALID_SNAPSHOT) {
        return {
          status: 'invalid-snapshot',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: true,
          posCorrection: 0,
          state: before,
        }
      }
      if (rc === ROLLBACK_STALE) {
        this.stale += 1
        return {
          status: 'stale',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: true,
          posCorrection: 0,
          state: before,
        }
      }
      if (rc === ROLLBACK_MATCHED || rc === ROLLBACK_CORRECTED || rc > 0) {
        this.lastServerTick = serverTick
        const afterLocal = this.wasm.readBall(this.activeBallId)
        this.currLocalState = afterLocal
        const after = afterLocal
          ? { pos: this.frame.toWorldPos(afterLocal.pos), vel: afterLocal.vel, spin: afterLocal.spin }
          : null
        const posCorrection = before && after ? vecLen(vecSub(after.pos, before.pos)) : 0
        this.lastPosCorrection = posCorrection
        if (posCorrection > this.maxPosCorrection) this.maxPosCorrection = posCorrection

        if (rc === ROLLBACK_MATCHED) {
          this.matches += 1
          this.lastReplayedTicks = 0
          return {
            status: 'matched',
            serverTick,
            clientTick: this.logicalTick,
            replayedTicks: 0,
            usedWasmRollback: true,
            posCorrection,
            state: after,
          }
        }

        // Refresh authoritative + replayed stateHistory from the native ring and update prevLocalState
        // so interpolation blends along the corrected trajectory and later extended-RTT compares hit.
        this.stateHistory.set(serverTick, {
          tick: serverTick,
          pos: [...serverSnap.pos],
          vel: [...serverSnap.vel],
          spin: [...serverSnap.spin],
        })
        for (let t = serverTick + 1; t < this.logicalTick; t++) {
          const replayed = this.wasm.readBallAtTick(this.activeBallId, (t - this.tickOffset) >>> 0)
          if (replayed) {
            this.stateHistory.set(t, {
              tick: t,
              pos: [...replayed.pos],
              vel: [...replayed.vel],
              spin: [...replayed.spin],
            })
          } else {
            this.stateHistory.delete(t)
          }
        }
        if (afterLocal) {
          this.stateHistory.set(this.logicalTick, {
            tick: this.logicalTick,
            pos: [...afterLocal.pos],
            vel: [...afterLocal.vel],
            spin: [...afterLocal.spin],
          })
        }
        if (rc > 0) {
          const prevSnap = this.stateHistory.get(this.logicalTick - 1)
          this.prevLocalState = prevSnap
            ? { pos: [...prevSnap.pos], vel: [...prevSnap.vel], spin: [...prevSnap.spin] }
            : afterLocal
        } else if (this.logicalTick === this.spawnTick) {
          this.prevLocalState = afterLocal
        }

        if (rc === ROLLBACK_CORRECTED) {
          this.corrected += 1
          this.lastReplayedTicks = 0
          return {
            status: 'corrected',
            serverTick,
            clientTick: this.logicalTick,
            replayedTicks: 0,
            usedWasmRollback: true,
            posCorrection,
            state: after,
          }
        }

        this.replays += 1
        this.lastReplayedTicks = rc
        return {
          status: 'replayed',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: rc,
          usedWasmRollback: true,
          posCorrection,
          state: after,
        }
      }
    }

    // Extended RTT fallback (`16 <= span <= maxHistoryTicks`, e.g. 133 ms+ RTT spikes):
    // 1. Require a valid non-negative wasm base tick (`span <= this.wasm.tick`) so replay never
    //    writes future ticks ahead of `SportsWorld::tick`.
    // 2. Compare against recorded predicted state first; skip replay if already within tolerance.
    // 3. On mismatch, snap & replay ONLY this client's ball (never calling `this.wasm.reset()`).
    if (span <= this.maxHistoryTicks && span <= this.wasm.tick) {
      const predicted = this.stateHistory.get(serverTick)
      if (predicted && snapshotWithin(predicted, serverSnap, 1e-3, 5e-2, 5e-2)) {
        this.lastServerTick = serverTick
        this.matches += 1
        this.lastReplayedTicks = 0
        this.lastPosCorrection = 0
        return {
          status: 'matched',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: false,
          posCorrection: 0,
          state: before,
        }
      }

      const targetTick = this.logicalTick
      const wasmBaseTick = this.wasm.tick - span
      const snappedOk = this.wasm.snapBall(
        this.activeBallId,
        wasmBaseTick,
        serverSnap.pos,
        serverSnap.vel,
        serverSnap.spin,
        true,
      )
      if (!snappedOk) {
        return {
          status: 'invalid-snapshot',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: false,
          posCorrection: 0,
          state: before,
        }
      }

      this.stateHistory.set(serverTick, {
        tick: serverTick,
        pos: [...serverSnap.pos],
        vel: [...serverSnap.vel],
        spin: [...serverSnap.spin],
      })

      let prevLocal: BallState | null = this.wasm.readBall(this.activeBallId)
      for (let i = 1; i <= span; i++) {
        const t = serverTick + i
        const swings = this.inputHistory.get(t)
        if (swings) {
          for (const sw of swings) {
            this.wasm.replayRacketSwing(sw.prev, sw.curr)
          }
        }
        const hits = this.hitHistory.get(t)
        if (hits) {
          for (const hit of hits) {
            this.wasm.replayBallHit(this.activeBallId, hit.vel, hit.spin, hit.sweetSpotOffset ?? 0)
          }
        }
        const recordTick = (wasmBaseTick + i) >>> 0
        this.wasm.replayBallStep(this.activeBallId, recordTick, this.useWorld)
        const stepped = this.wasm.readBall(this.activeBallId)
        if (stepped) {
          if (i < span) prevLocal = stepped
          this.stateHistory.set(t, {
            tick: t,
            pos: [...stepped.pos],
            vel: [...stepped.vel],
            spin: [...stepped.spin],
          })
        }
      }

      this.logicalTick = targetTick
      this.tickOffset = targetTick - this.wasm.tick
      this.lastServerTick = serverTick
      const afterLocal = this.wasm.readBall(this.activeBallId)
      this.prevLocalState = prevLocal
      this.currLocalState = afterLocal
      const after = afterLocal
        ? { pos: this.frame.toWorldPos(afterLocal.pos), vel: afterLocal.vel, spin: afterLocal.spin }
        : null
      const posCorrection = before && after ? vecLen(vecSub(after.pos, before.pos)) : 0
      this.lastPosCorrection = posCorrection
      if (posCorrection > this.maxPosCorrection) this.maxPosCorrection = posCorrection

      if (span === 0) {
        this.corrected += 1
        this.lastReplayedTicks = 0
        return {
          status: 'corrected',
          serverTick,
          clientTick: this.logicalTick,
          replayedTicks: 0,
          usedWasmRollback: false,
          posCorrection,
          state: after,
        }
      }

      this.replays += 1
      this.lastReplayedTicks = span
      return {
        status: 'replayed',
        serverTick,
        clientTick: this.logicalTick,
        replayedTicks: span,
        usedWasmRollback: false,
        posCorrection,
        state: after,
      }
    }

    this.outOfWindow += 1
    return {
      status: 'out-of-window',
      serverTick,
      clientTick: this.logicalTick,
      replayedTicks: 0,
      usedWasmRollback: false,
      posCorrection: 0,
      state: before,
    }
  }

  getStats(): RollbackStats {
    return {
      reconciliations: this.reconciliations,
      matches: this.matches,
      corrected: this.corrected,
      replays: this.replays,
      snapped: this.snapped,
      stale: this.stale,
      outOfWindow: this.outOfWindow,
      lastReplayedTicks: this.lastReplayedTicks,
      lastPosCorrection: this.lastPosCorrection,
      maxPosCorrection: this.maxPosCorrection,
    }
  }

  private pruneHistory(): void {
    const oldestKeep = this.logicalTick - this.maxHistoryTicks
    if (oldestKeep <= 0) return
    for (const k of this.inputHistory.keys()) {
      if (k < oldestKeep) this.inputHistory.delete(k)
    }
    for (const k of this.hitHistory.keys()) {
      if (k < oldestKeep) this.hitHistory.delete(k)
    }
    for (const k of this.stateHistory.keys()) {
      if (k < oldestKeep) this.stateHistory.delete(k)
    }
  }
}
