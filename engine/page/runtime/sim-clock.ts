// Standalone monotonic simulation clock (#1493), ready for direct lift into `engine/runtime/` (#1506, #1508).
// Consolidates world tempo, spell slow-mo, racing Zone, weapon-wheel slow-mo, animation play-clock holds,
// epoch-offset world time, and pausable gameplay timers behind one deterministic f64 clock with zero
// SF-specific dependencies and zero per-frame allocations.

export type SimRateChannel = 'tempo' | 'spell' | 'racing' | 'wheel' | (string & {})

export interface SimClockOptions {
  /** Initial epoch offset in seconds for `worldTime` in solo mode (default 0). */
  readonly epochSec?: number
  /** Maximum unscaled wall dt accepted per step, in seconds (default 0.1 s = 100 ms). */
  readonly maxDt?: number
  /** Injectable monotonic wall clock in milliseconds (defaults to `performance.now`). */
  readonly nowWallMs?: () => number
}

export interface SimClockSnapshot {
  /** Monotonic simulation time in seconds (f64). Frozen while paused; never decreases on rewind; scales by active rate channels. */
  readonly simTime: number
  /** Monotonic simulation time in milliseconds (f64, `simTime * 1000`). */
  readonly simTimeMs: number
  /** Rewindable solo temporal cursor in seconds (f64). Advances with `dt` on normal steps and moves with `applyRewindDelta`. */
  readonly worldCursor: number
  /** Epoch-offset world time in seconds (`epochSec + worldCursor` solo, or authoritative external clock when shared). */
  readonly worldTime: number
  /** Play/animation time in milliseconds (held while solo-paused so clips freeze in mid-stride; runs live when shared). */
  readonly playTimeMs: number
  /** Last clamped unscaled wall dt in seconds (`[0, maxDt]`). */
  readonly rawDt: number
  /** Last effective scaled simulation dt in seconds (`paused ? 0 : rawDt * rate`). */
  readonly dt: number
  /** Effective combined time scale (`0` when paused, else product of all active rate channels). */
  readonly rate: number
  /** Combined rate of all channels ignoring pause. */
  readonly unpausedRate: number
  /** Whether simulation time is currently paused. */
  readonly paused: boolean
  /** Whether an external authoritative clock (multiplayer) owns `worldTime` and play-clock continuity. */
  readonly shared: boolean
}

export interface SimClock {
  readonly simTime: number
  readonly simTimeMs: number
  readonly worldCursor: number
  readonly worldTime: number
  readonly playTimeMs: number
  readonly rawDt: number
  readonly dt: number
  /** Effective time scale: `0` when paused, otherwise the product of all rate channels. */
  readonly rate: number
  /** Product of all rate channels, ignoring `paused`. */
  readonly unpausedRate: number
  readonly paused: boolean
  readonly shared: boolean

  /** Epoch-offset world time in seconds (drop-in compatible with `{ now(): number }` world/folk clocks). */
  now(): number
  /** Monotonic simulation time in milliseconds for gameplay cooldowns, deadlines, and timers. */
  nowMs(): number
  /** Play/animation time in milliseconds at `wallMs` (drop-in compatible with `PlayClock.at`). */
  playAtMs(wallMs: number): number
  /** Play/animation time in milliseconds right now (drop-in compatible with `PlayClock.now`). */
  playNowMs(): number
  /** Holds or resumes the play/animation clock at `wallMs` (no-op when unchanged). */
  holdPlay(on: boolean, wallMs?: number): void

  /** Pauses or resumes simulation time (and holds the play clock when solo). */
  setPaused(paused: boolean, wallMs?: number): void
  /** Configures shared/multiplayer mode with an optional authoritative world clock in seconds. */
  setShared(shared: boolean, externalClockSec?: (() => number) | null, wallMs?: number): void
  /** Sets the solo epoch offset in seconds for `worldTime`. */
  setEpoch(epochSec: number): void
  /** Sets a named time-scale channel (`tempo`, `spell`, `racing`, `wheel`, or custom). Non-finite/negative values clamp safely. */
  setRate(channel: SimRateChannel, value: number): void
  /** Reads a named time-scale channel (defaults to `1`). */
  getRate(channel: SimRateChannel): number

  /**
   * Advances simulation time by one frame of unscaled wall time `rawDtSec` (seconds).
   * Guards NaN/Infinity/negative inputs, clamps to `[0, maxDt]`, and returns the effective scaled `dt` in seconds.
   */
  step(rawDtSec: number, wallNowMs?: number): number
  /**
   * Synchronizes the rewindable `worldCursor` by an explicit rewind delta (seconds) when a time-rewind subsystem
   * owns the temporal cursor, while keeping monotonic `simTime` / `nowMs()` non-decreasing and updating frame delta
   * telemetry (`rawDt`, `dt`). When `replaceLastStep` is true, restores the exact pre-step `simTime`/`worldCursor`
   * from the immediately preceding `step()` call before applying `deltaSec` (used when an external runtime ticked
   * the clock before the frame's rewind state was evaluated). Ignores non-finite deltas.
   */
  applyRewindDelta(deltaSec: number, rawDtSec?: number, wallNowMs?: number, replaceLastStep?: boolean): void
  /** Resets accumulated time, channels, and pause state (primarily for world resets and tests). */
  reset(options?: { readonly epochSec?: number; readonly wallNowMs?: number }): void
  /** Returns an immutable point-in-time snapshot (for telemetry, assertions, and debugging). */
  snapshot(): SimClockSnapshot
}

const DEFAULT_MAX_DT = 0.1

const defaultWallNowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()

function sanitizeRate(value: number): number {
  if (!Number.isFinite(value)) return 1
  return value <= 0 ? 0 : value
}

function sanitizeDt(rawDtSec: number, maxDt: number): number {
  if (!Number.isFinite(rawDtSec) || rawDtSec <= 0) return 0
  return rawDtSec > maxDt ? maxDt : rawDtSec
}

export function createSimClock(options: SimClockOptions = {}): SimClock {
  const maxDt = Number.isFinite(options.maxDt) && (options.maxDt as number) > 0 ? (options.maxDt as number) : DEFAULT_MAX_DT
  const nowWallMs = options.nowWallMs ?? defaultWallNowMs

  let epochSec = Number.isFinite(options.epochSec) ? (options.epochSec as number) : 0
  let simTime = 0
  let worldCursor = 0
  let prevSimTime = 0
  let prevWorldCursor = 0
  let hasLastStep = false
  let rawDt = 0
  let dt = 0
  let paused = false
  let shared = false
  let externalClockSec: (() => number) | null = null

  // Fast monomorphic slots for the four built-in rate channels (zero Map lookups on the hot path).
  let tempoRate = 1
  let spellRate = 1
  let racingRate = 1
  let wheelRate = 1
  let extraRates: Map<string, number> | null = null
  let extraProduct = 1

  // Play-clock hold state (f64 ms): mirrors `createPlayClock()` so skeletal clips freeze cleanly on solo pause.
  let playStoodMs = 0
  let playSinceMs: number | null = null

  const recomputeExtra = (): void => {
    if (!extraRates || extraRates.size === 0) {
      extraProduct = 1
      return
    }
    let prod = 1
    for (const v of extraRates.values()) prod *= v
    extraProduct = prod
  }

  const getUnpausedRate = (): number => tempoRate * spellRate * racingRate * wheelRate * extraProduct

  const getRate = (channel: SimRateChannel): number => {
    switch (channel) {
      case 'tempo': return tempoRate
      case 'spell': return spellRate
      case 'racing': return racingRate
      case 'wheel': return wheelRate
      default: return extraRates?.get(channel) ?? 1
    }
  }

  const setRate = (channel: SimRateChannel, value: number): void => {
    const clean = sanitizeRate(value)
    switch (channel) {
      case 'tempo': tempoRate = clean; return
      case 'spell': spellRate = clean; return
      case 'racing': racingRate = clean; return
      case 'wheel': wheelRate = clean; return
      default:
        if (clean === 1) {
          if (extraRates?.delete(channel)) recomputeExtra()
        } else {
          if (!extraRates) extraRates = new Map()
          extraRates.set(channel, clean)
          recomputeExtra()
        }
    }
  }

  const playAtMs = (wallMs: number): number => {
    const w = Number.isFinite(wallMs) ? wallMs : nowWallMs()
    return (playSinceMs ?? w) - playStoodMs
  }

  const holdPlay = (on: boolean, wallMs?: number): void => {
    const w = wallMs !== undefined && Number.isFinite(wallMs) ? wallMs : nowWallMs()
    if (on) {
      if (playSinceMs === null) playSinceMs = w
    } else if (playSinceMs !== null) {
      playStoodMs += Math.max(0, w - playSinceMs)
      playSinceMs = null
    }
  }

  const setPaused = (nextPaused: boolean, wallMs?: number): void => {
    paused = Boolean(nextPaused)
    holdPlay(paused && !shared, wallMs)
  }

  const setShared = (nextShared: boolean, external?: (() => number) | null, wallMs?: number): void => {
    shared = Boolean(nextShared)
    externalClockSec = shared ? (external ?? null) : null
    holdPlay(paused && !shared, wallMs)
  }

  const getWorldTime = (): number => {
    if (shared && externalClockSec) {
      const ext = externalClockSec()
      if (Number.isFinite(ext)) return ext
    }
    return epochSec + worldCursor
  }

  const step = (rawDtSec: number, wallNowMs?: number): number => {
    if (wallNowMs !== undefined) holdPlay(paused && !shared, wallNowMs)
    rawDt = sanitizeDt(rawDtSec, maxDt)
    prevSimTime = simTime
    prevWorldCursor = worldCursor
    hasLastStep = true
    const effectiveRate = paused ? 0 : getUnpausedRate()
    dt = rawDt * effectiveRate
    if (dt > 0) {
      simTime += dt
      worldCursor += dt
    }
    return dt
  }

  const applyRewindDelta = (
    deltaSec: number,
    rawDtSec?: number,
    wallNowMs?: number,
    replaceLastStep = false,
  ): void => {
    if (wallNowMs !== undefined) holdPlay(paused && !shared, wallNowMs)
    if (rawDtSec !== undefined) rawDt = sanitizeDt(rawDtSec, maxDt)
    if (replaceLastStep && hasLastStep) {
      simTime = prevSimTime
      worldCursor = prevWorldCursor
    }
    hasLastStep = false
    if (!Number.isFinite(deltaSec) || deltaSec === 0) {
      dt = 0
      return
    }
    worldCursor = Math.max(0, worldCursor + deltaSec)
    // Forward deltas during live recording advance monotonic gameplay time; backward rewind deltas never decrease `simTime`.
    if (deltaSec > 0 && !paused) {
      simTime += deltaSec
      dt = deltaSec
    } else {
      dt = 0
    }
  }

  const reset = (opts?: { readonly epochSec?: number; readonly wallNowMs?: number }): void => {
    if (opts?.epochSec !== undefined && Number.isFinite(opts.epochSec)) epochSec = opts.epochSec
    hasLastStep = false
    prevSimTime = 0
    prevWorldCursor = 0
    simTime = 0
    worldCursor = 0
    rawDt = 0
    dt = 0
    paused = false
    tempoRate = 1
    spellRate = 1
    racingRate = 1
    wheelRate = 1
    extraRates?.clear()
    extraProduct = 1
    playStoodMs = 0
    playSinceMs = null
    if (opts?.wallNowMs !== undefined) holdPlay(false, opts.wallNowMs)
  }

  return {
    get simTime() { return simTime },
    get simTimeMs() { return simTime * 1000 },
    get worldCursor() { return worldCursor },
    get worldTime() { return getWorldTime() },
    get playTimeMs() { return playAtMs(nowWallMs()) },
    get rawDt() { return rawDt },
    get dt() { return dt },
    get rate() { return paused ? 0 : getUnpausedRate() },
    get unpausedRate() { return getUnpausedRate() },
    get paused() { return paused },
    get shared() { return shared },
    now: getWorldTime,
    nowMs: () => simTime * 1000,
    playAtMs,
    playNowMs: () => playAtMs(nowWallMs()),
    holdPlay,
    setPaused,
    setShared,
    setEpoch(sec: number) {
      if (Number.isFinite(sec)) epochSec = sec
    },
    setRate,
    getRate,
    step,
    applyRewindDelta,
    reset,
    snapshot(): SimClockSnapshot {
      const unpaused = getUnpausedRate()
      return {
        simTime,
        simTimeMs: simTime * 1000,
        worldCursor,
        worldTime: getWorldTime(),
        playTimeMs: playAtMs(nowWallMs()),
        rawDt,
        dt,
        rate: paused ? 0 : unpaused,
        unpausedRate: unpaused,
        paused,
        shared,
      }
    },
  }
}

let activeSimClock: SimClock | null = null

/** Returns the active page `SimClock`, lazily creating a default instance if none has been registered. */
export function getActiveSimClock(): SimClock {
  if (!activeSimClock) activeSimClock = createSimClock()
  return activeSimClock
}

/** Registers the engine's authoritative `SimClock` (called by composition root or `createEngine`). */
export function setActiveSimClock(clock: SimClock): SimClock {
  activeSimClock = clock
  return clock
}
