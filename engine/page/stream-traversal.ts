// Traversal controllers for unscripted high-speed police chases, shortcuts & 180-deg J-turns (#1617):
// 1. Asymmetric velocity-biased clipmap centering (+25-30% box shift -> +50-60% forward L0 reach,
//    20-25% behind) with smooth hard-braking / low-speed / turn-burst re-centering to 50/50.
// 2. Breadcrumb trail eviction hysteresis (10-15 s TTL) so a 180-deg U-turn reuses hot GPU sectors
//    and Bay tiles with near-zero re-baking.
// 3. Turn-burst bandwidth reallocation: yaw-rate spike detector (300-500 ms window) that pauses
//    .far band-1/2 uploads and rear-hemisphere baking and funnels 100% bandwidth forward.

/** Breadcrumb trail eviction-hysteresis TTL (14 s, within the 10-15 s window). */
export const BREADCRUMB_TTL_MS = 14_000

/** Yaw-rate threshold (rad/s) triggering turn-burst bandwidth reallocation (~103 deg/s). */
export const TURN_BURST_YAW_RATE = 1.8
/** Duration (ms) to hold turn-burst after a yaw-rate spike (400 ms, within 300-500 ms). */
export const TURN_BURST_HOLD_MS = 400

/** Maximum clipmap forward center bias fraction of box width (~28% -> +57% forward reach, 25% rear on 16-wide box). */
export const CLIPMAP_MAX_BIAS_FRAC = 0.28
/** Speed (m/s) below which clipmap stays 50/50 symmetric for tight turns / walking. */
export const CLIPMAP_LOW_SPEED_MPS = 8
/** Speed (m/s) at which full asymmetric forward bias is reached (~78 mph). */
export const CLIPMAP_FULL_SPEED_MPS = 35
/** Deceleration (m/s^2) considered hard braking, smoothly re-centering the clipmap to 50/50. */
export const CLIPMAP_HARD_BRAKE_MPS2 = -6.0
/** Hysteresis deadband (sectors) preventing integer shift chatter when hovering near a rounding boundary. */
const SHIFT_DEADBAND = 0.32

/** Wraps an angle difference in radians to `[-pi, pi]`. */
export function wrapAnglePi(rad: number): number {
  let a = rad
  while (a > Math.PI) a -= Math.PI * 2
  while (a < -Math.PI) a += Math.PI * 2
  return a
}

export interface ClipmapBiasOutput {
  /** Smoothed normalized bias vector in `[-CLIPMAP_MAX_BIAS_FRAC, +CLIPMAP_MAX_BIAS_FRAC]` per axis. */
  readonly biasX: number
  readonly biasZ: number
  /** Current horizontal speed in m/s. */
  readonly speedMps: number
  /** Smoothed longitudinal acceleration in m/s^2 (negative under braking). */
  readonly accelMps2: number
  /** True when hard braking is actively pulling the clipmap back toward 50/50. */
  readonly braking: boolean
}

/**
 * Stateful smooth asymmetric clipmap centering controller (zero per-frame allocations).
 * Given horizontal eye velocity in cells/sec (10 cells = 1 m), smoothly shifts the clipmap box
 * forward by up to ~25-30% along travel heading at speed, and smoothly re-centers to 50/50 under
 * hard braking, low speed, or turn-burst J-turns.
 */
export class ClipmapCenterBias {
  private biasX = 0
  private biasZ = 0
  private prevSpeedMps = 0
  private smoothAccelMps2 = 0
  private lastNow = NaN
  /** Per-level latched integer sector offsets for deadband hysteresis (up to 16 levels). */
  private readonly latchedX = new Int32Array(16)
  private readonly latchedZ = new Int32Array(16)
  private readonly out: { biasX: number; biasZ: number; speedMps: number; accelMps2: number; braking: boolean } = {
    biasX: 0, biasZ: 0, speedMps: 0, accelMps2: 0, braking: false,
  }

  /** Resets smoothed bias and latched offsets (e.g. on teleport or realm swap). */
  reset(): void {
    this.biasX = 0
    this.biasZ = 0
    this.prevSpeedMps = 0
    this.smoothAccelMps2 = 0
    this.lastNow = NaN
    this.latchedX.fill(0)
    this.latchedZ.fill(0)
  }

  /**
   * Advances the asymmetric bias by `dt` seconds from velocity `(vxCells, vzCells)` in cells/sec.
   * When `enabled` is false (e.g. `leadAsks = false`), smoothly resets to 0.
   */
  update(vxCells: number, vzCells: number, nowMs: number, enabled: boolean, turnBurstActive = false): ClipmapBiasOutput {
    const dt = Number.isFinite(this.lastNow) ? Math.max(0.001, Math.min(0.25, (nowMs - this.lastNow) * 0.001)) : 1 / 60
    this.lastNow = nowMs

    const speedCells = Math.hypot(vxCells, vzCells)
    const speedMps = speedCells * 0.1
    const rawAccel = (speedMps - this.prevSpeedMps) / dt
    this.prevSpeedMps = speedMps
    // Low-pass filter acceleration (tau = 0.12 s) to reject single-frame velocity jitter.
    const accelAlpha = 1 - Math.exp(-dt / 0.12)
    this.smoothAccelMps2 += (rawAccel - this.smoothAccelMps2) * accelAlpha

    const braking = this.smoothAccelMps2 <= CLIPMAP_HARD_BRAKE_MPS2
    let targetX = 0
    let targetZ = 0
    if (enabled && !turnBurstActive && speedMps > CLIPMAP_LOW_SPEED_MPS && speedCells > 1e-3) {
      const speedShare = Math.min(1, (speedMps - CLIPMAP_LOW_SPEED_MPS) / (CLIPMAP_FULL_SPEED_MPS - CLIPMAP_LOW_SPEED_MPS))
      // Smoothly attenuate forward bias toward 0 under hard braking (-4..-10 m/s^2 -> 1..0).
      const brakeScale = this.smoothAccelMps2 < -4.0
        ? Math.max(0, Math.min(1, 1 - (-this.smoothAccelMps2 - 4.0) / 6.0))
        : 1.0
      const mag = CLIPMAP_MAX_BIAS_FRAC * speedShare * brakeScale
      const invSpeed = 1 / speedCells
      targetX = vxCells * invSpeed * mag
      targetZ = vzCells * invSpeed * mag
    }

    // Re-center fast under hard braking / turn-burst / stopping (tau = 0.22 s); ramp forward smoothly (tau = 0.55 s).
    const curMag = Math.hypot(this.biasX, this.biasZ)
    const tgtMag = Math.hypot(targetX, targetZ)
    const tau = !enabled || turnBurstActive || braking || tgtMag < curMag ? 0.22 : 0.55
    const alpha = 1 - Math.exp(-dt / tau)
    this.biasX += (targetX - this.biasX) * alpha
    this.biasZ += (targetZ - this.biasZ) * alpha
    if (Math.abs(this.biasX) < 1e-4 && targetX === 0) this.biasX = 0
    if (Math.abs(this.biasZ) < 1e-4 && targetZ === 0) this.biasZ = 0

    this.out.biasX = this.biasX
    this.out.biasZ = this.biasZ
    this.out.speedMps = speedMps
    this.out.accelMps2 = this.smoothAccelMps2
    this.out.braking = braking
    return this.out
  }

  /**
   * Quantizes the smoothed bias to an integer sector offset for `levelIndex` with deadband hysteresis,
   * guaranteeing at least 20-25% rear sectors remain behind the eye (`maxShift <= floor(g * 0.28)`).
   */
  sectorOffset(levelIndex: number, gridX: number, gridZ: number, out: [number, number]): void {
    // Apply asymmetric forward bias to the fine near-field clipmaps (L0..L1, 6.4 m and 12.8 m sectors)
    // where high-speed traversal exhausts symmetric half-box reach in <1 s; coarser cascades (L2+)
    // already span >=200 m ahead and stay 50/50 symmetric so coarse columns don't churn on acceleration.
    if (levelIndex > 1 || (this.biasX === 0 && this.biasZ === 0 && this.latchedX[levelIndex] === 0 && this.latchedZ[levelIndex] === 0)) {
      this.latchedX[levelIndex] = 0
      this.latchedZ[levelIndex] = 0
      out[0] = 0
      out[1] = 0
      return
    }
    const maxShiftX = Math.max(0, Math.min(Math.floor(gridX * CLIPMAP_MAX_BIAS_FRAC), (gridX >> 1) - (gridX >= 8 ? 2 : 1)))
    const maxShiftZ = Math.max(0, Math.min(Math.floor(gridZ * CLIPMAP_MAX_BIAS_FRAC), (gridZ >> 1) - (gridZ >= 8 ? 2 : 1)))
    const rawX = Math.max(-maxShiftX, Math.min(maxShiftX, this.biasX * gridX))
    const rawZ = Math.max(-maxShiftZ, Math.min(maxShiftZ, this.biasZ * gridZ))

    let lx = this.latchedX[levelIndex]
    let lz = this.latchedZ[levelIndex]
    if (Math.abs(rawX - lx) >= 0.5 + SHIFT_DEADBAND || (rawX === 0 && lx !== 0)) {
      lx = Math.round(rawX)
      this.latchedX[levelIndex] = lx
    }
    if (Math.abs(rawZ - lz) >= 0.5 + SHIFT_DEADBAND || (rawZ === 0 && lz !== 0)) {
      lz = Math.round(rawZ)
      this.latchedZ[levelIndex] = lz
    }
    out[0] = lx
    out[1] = lz
  }
}

/**
 * Yaw-rate spike detector for Turn-Burst Bandwidth Reallocation (#1617).
 * Tracks horizontal camera heading angular velocity and activates a 400 ms burst window whenever
 * `|yawRate|` exceeds `TURN_BURST_YAW_RATE` (sharp hairpin, drift, 180-deg J-turn, or fast pan).
 */
export class TurnBurstController {
  private prevHeading = NaN
  private activeUntil = -Infinity
  private lastYawRate = 0
  private triggerCount = 0

  /** Current smoothed/instantaneous |yawRate| (rad/s) from the most recent `update()`. */
  get yawRate(): number { return this.lastYawRate }
  /** Total number of turn-burst spikes detected. */
  get triggers(): number { return this.triggerCount }

  reset(): void {
    this.prevHeading = NaN
    this.activeUntil = -Infinity
    this.lastYawRate = 0
  }

  /**
   * Feeds the current horizontal forward vector `(fwdX, fwdZ)`, frame `dt` (sec), and `nowMs`.
   * Ignores deliberate camera cuts/teleports (`suppress = true`) so teleports do not falsely fire turn-burst.
   * Returns whether turn-burst is currently active.
   */
  update(fwdX: number, fwdZ: number, dtSec: number, nowMs: number, suppress = false): boolean {
    const horizLen = Math.hypot(fwdX, fwdZ)
    if (suppress || horizLen < 1e-4) {
      this.prevHeading = horizLen >= 1e-4 ? Math.atan2(fwdX, -fwdZ) : NaN
      this.lastYawRate = 0
      return nowMs < this.activeUntil && !suppress
    }
    const heading = Math.atan2(fwdX, -fwdZ)
    if (Number.isFinite(this.prevHeading)) {
      const dYaw = Math.abs(wrapAnglePi(heading - this.prevHeading))
      const rate = dYaw / Math.max(dtSec, 1e-3)
      this.lastYawRate = rate
      // Ignore instantaneous 180-deg single-frame cuts (> 25 rad/s at 60 Hz) unless continuous.
      if (rate >= TURN_BURST_YAW_RATE && dYaw < Math.PI * 0.85) {
        if (nowMs >= this.activeUntil) this.triggerCount++
        this.activeUntil = Math.max(this.activeUntil, nowMs + TURN_BURST_HOLD_MS)
      }
    } else {
      this.lastYawRate = 0
    }
    this.prevHeading = heading
    return nowMs < this.activeUntil
  }

  /** True if turn-burst is currently active at `nowMs`. */
  isActive(nowMs: number): boolean {
    return nowMs < this.activeUntil
  }
}

/**
 * Bounded TTL breadcrumb trail tagging recently traversed sector columns or tiles (10-15 s)
 * as low-eviction-priority for 180-deg J-turn reuse (#1617).
 */
export class BreadcrumbTrail<K> {
  private readonly stamps = new Map<K, number>()
  private readonly ttlMs: number
  private readonly maxEntries: number
  private lastPruneAt = -Infinity

  constructor(ttlMs = BREADCRUMB_TTL_MS, maxEntries = 512) {
    this.ttlMs = ttlMs
    this.maxEntries = maxEntries
  }

  get size(): number { return this.stamps.size }

  /** Tags `key` as freshly traversed at `nowMs`. */
  mark(key: K, nowMs: number): void {
    this.stamps.delete(key)
    this.stamps.set(key, nowMs)
    if (this.stamps.size > this.maxEntries || nowMs - this.lastPruneAt >= 2000) {
      this.prune(nowMs)
    }
  }

  /** True if `key` was traversed within the last `ttlMs` milliseconds. */
  has(key: K, nowMs: number): boolean {
    const ts = this.stamps.get(key)
    if (ts === undefined) return false
    if (nowMs - ts > this.ttlMs) {
      this.stamps.delete(key)
      return false
    }
    return true
  }

  /** Prunes expired entries and enforces `maxEntries` (oldest-first). */
  prune(nowMs: number): void {
    this.lastPruneAt = nowMs
    const cutoff = nowMs - this.ttlMs
    for (const [k, ts] of this.stamps) {
      if (ts < cutoff || this.stamps.size > this.maxEntries) {
        this.stamps.delete(k)
      } else {
        // Insertion order is monotonic in `nowMs`, so we can stop once fresh & under cap.
        break
      }
    }
  }

  clear(): void {
    this.stamps.clear()
    this.lastPruneAt = -Infinity
  }
}
