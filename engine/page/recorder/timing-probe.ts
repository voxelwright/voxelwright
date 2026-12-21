// Frame timing, stall suppression holds, and low-frame-rate probe (#1686).
// Keeps steady-state per-frame sampling allocation-free via pre-allocated Float32Array rings and hoisted stall handler.
import type { GovernorFacts, RecorderDeps } from '../recorder.ts'
import { r1, r2, r3, type PushAnomalyFn, type PushEventFn, type RecorderProbe } from './shared.ts'
import { blameWindow, culpritName, firstUsesIn, STEER_DETAIL_MS, type FrameSample, type FrameTimeline, type StallCulprit } from '../stall-blame.ts'

/** How far before a stall's gap a first use still counts, ms. */
const FIRST_USE_LOOKBACK_MS = 1000
export const GAPS_MAX = 600
export const STALL_MS = 150
/** Ordinary cooldown between `frame_stall` anomalies in the same phase (boot vs play), ms (#1658/#1924). */
export const STALL_COOLDOWN_MS = 2000
/** A stall exceeding the active cooldown window's worst by this factor bypasses cooldown so escalating hitches are never dropped. */
export const STALL_ESCALATION_RATIO = 1.2
/** Hard burst window and cap for cooldown bypasses so sustained low FPS cannot flood the trace. */
export const STALL_BURST_WINDOW_MS = 5000
export const STALL_BURST_MAX = 8
/** A `draw` lap over this carries `draw.<part>` sub-laps on `frame_stall`, ms (#1658/#1924). */
export const DRAW_DETAIL_MS = 10
/** An `overlay` lap over this carries `overlay.<part>` sub-laps on `frame_stall`, ms (#1658/#1924). */
export const OVERLAY_DETAIL_MS = 5
/** Active frames observed after each `cold_draw` event to measure whether it caused a Metal/GPU stall. */
export const COLD_DRAW_FOLLOW_FRAMES = 2
export const COLD_DRAW_GAPS_MAX = 64
export const LOW_FPS_WINDOW_MS = 10_000
export const LOW_FPS_RATIO = 1.25
export const LOW_FPS_COOLDOWN_MS = 30_000
export const LOW_FPS_EVERY_MS = 1000
/** A gap this long is a resume or a hitch (`frame_stall` reports it), not a frame rate: it is left out of the window. */
export const LOW_FPS_LONG_MS = 1000
export const LOW_FPS_MIN_FRAMES = 20
/** Ten seconds at 400 Hz; a full ring is judged as it is. */
export const LOW_FPS_RING = 4096
export const DEFAULT_TARGET_FPS = 60

/** The target a session is judged against: the pacer's rate, or 60 when it draws every refresh or none is given. */
export const targetFpsOf = (fps: number | undefined): number =>
  typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_TARGET_FPS

/** The `k`-th smallest of `a[0..n)`, in place (Hoare's selection): no allocation, average O(n). */
export function selectKth(a: Float32Array, n: number, k: number): number {
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const pivot = a[(lo + hi) >> 1]
    let i = lo
    let j = hi
    while (i <= j) {
      while (a[i] < pivot) i++
      while (a[j] > pivot) j--
      if (i <= j) {
        const t = a[i]; a[i] = a[j]; a[j] = t
        i++
        j--
      }
    }
    if (k <= j) hi = j
    else if (k >= i) lo = i
    else return a[k]
  }
  return a[k]
}

const governorOf = (g: GovernorFacts | null | undefined): GovernorFacts | null =>
  g ? { role: String(g.role).slice(0, 24), scale: r2(g.scale), floor: r2(g.floor), shed: g.shed,
    ...(typeof g.pinned === 'boolean' ? { pinned: g.pinned } : {}),
    ...(g.pinnedReason !== undefined ? { pinnedReason: g.pinnedReason === null ? null : String(g.pinnedReason).slice(0, 24) } : {}) } : null

/** A pending or completed queue wait, plus the most recent interval between frame completions. */
export interface QueueSample {
  startMs: number
  endMs: number | null
  depth: number
  gpuIntervalMs?: number | null
}
/** Max active frame gap measured across the 1-2 frames immediately following a `cold_draw` event (#1658/#1924). */
export interface ColdDrawGap {
  t: number
  pipeline: string
  maxGapMs: number
  /** Number of active post-event frames observed (0..COLD_DRAW_FOLLOW_FRAMES). */
  frames: number
  /** True when the `cold_draw` occurred while the boot loader was still up. */
  behindLoader?: boolean
}

type TimingCulprit = Omit<StallCulprit, 'kind'> & { kind: StallCulprit['kind'] | 'gpu-queue' }
export type TimingSample = FrameSample & {
  readonly queue?: QueueSample
  /** The parts of a long `draw` lap (`> DRAW_DETAIL_MS`), kept apart so they split no lap (#1658/#1924). */
  readonly drawParts?: FrameTimeline
  /** The parts of a long `overlay` lap (`> OVERLAY_DETAIL_MS`), kept apart so they split no lap (#1658/#1924). */
  readonly overlayParts?: FrameTimeline
}

export interface TimingProbeOptions {
  startedMs: number
  behindLoader?: (at: number) => boolean
  settings: RecorderDeps['settings']
  governor?: RecorderDeps['governor']
  playerCell: () => [number, number, number]
  pushEvent: PushEventFn
  pushAnomaly: PushAnomalyFn
}

export interface TimingProbe extends RecorderProbe {
  readonly frames: number
  readonly stalls: number
  readonly worstGapMs: number
  readonly hiddenUntil: number
  sampleFrame(
    gapMs: number,
    now: number,
    p: ReturnType<RecorderDeps['perf']>,
    rawPerf?: TimingSample,
    stepDt?: number,
  ): void
  pauseChanged(paused: boolean, at: number): void
  suppressHidden(untilMs: number, hidden: boolean): void
  noteColdDraw(pipeline: string, atMs: number, t: number): void
  coldDrawGapsSnapshot(): ColdDrawGap[]
  beginHold(reason?: string, maxMs?: number): number
  endHold(id?: number): void
  hold(ms: number, reason?: string): void
  summaryTiming(): { gpuIntervalMs: number | null; fpsP50: number; fpsP95: number; worstGapMs: number; stalls: number; frames: number; coldDraws: number; worstColdDrawGapMs: number }
  clear(): void
}

interface StallGate {
  lastAtMs: number
  windowMaxMs: number
  burstAt: Float64Array
  burstHead: number
  burstCount: number
}

const makeStallGate = (): StallGate => ({
  lastAtMs: -Infinity,
  windowMaxMs: 0,
  burstAt: new Float64Array(STALL_BURST_MAX),
  burstHead: 0,
  burstCount: 0,
})

const resetStallGate = (g: StallGate): void => {
  g.lastAtMs = -Infinity
  g.windowMaxMs = 0
  g.burstAt.fill(0)
  g.burstHead = 0
  g.burstCount = 0
}

interface ColdDrawTrack {
  readonly atMs: number
  readonly gap: ColdDrawGap
}

export function createTimingProbe(opts: TimingProbeOptions): TimingProbe {
  let attached = false
  let gpuIntervalMs: number | null = null
  let frames = 0
  let stalls = 0
  let worstGapMs = 0
  let hiddenUntil = 0
  let hidden = false
  // Modal changes can run between widely separated frames. Keep edges until
  // the refresh timestamp reaches them (a delayed rAF can predate the event).
  const pauses: { paused: boolean; at: number }[] = []
  let wasPaused = false

  // Pre-allocated ring buffers (zero per-frame allocations in steady state).
  const gapRing = new Float32Array(GAPS_MAX)
  const gapScratch = new Float32Array(GAPS_MAX)
  let gapHead = 0
  let gapCount = 0

  const lowRing = new Float32Array(LOW_FPS_RING)
  const lowScratch = new Float32Array(LOW_FPS_RING)
  let lowHead = 0
  let lowCount = 0
  let lowJudgedAt = -Infinity

  // Harness-declared stall-suppression windows (never called during live play).
  let nextHoldId = 1
  const activeHolds = new Map<number, { reason: string; expiresAt: number }>()
  let holdUntil = 0
  let holdSpanned = false
  let lastHoldEndedAt = -Infinity

  // Per-phase stall cooldown/escalation gates (boot vs play kept separate so a boot freeze never hides a play hitch).
  const bootGate = makeStallGate()
  const playGate = makeStallGate()
  const reportedFirstUses = new Set<string>()

  // Post-`cold_draw` active frame gap tracking (zero steady-state per-frame allocations when `pendingColdDraws === 0`).
  const coldDrawTracks: ColdDrawTrack[] = []
  let pendingColdDraws = 0
  let inPlayColdDraws = 0
  let worstInPlayColdDrawGapMs = 0

  const observeColdDrawGap = (activeMs: number, frameEndMs: number): void => {
    const gap = r1(activeMs)
    for (let i = coldDrawTracks.length - 1; i >= 0; i--) {
      const tr = coldDrawTracks[i]
      const entry = tr.gap
      if (entry.frames >= COLD_DRAW_FOLLOW_FRAMES) break
      // Delayed rAF timestamps preceding the cold_draw event must not consume its post-event window.
      if (!(frameEndMs > tr.atMs)) continue
      if (gap > entry.maxGapMs) {
        entry.maxGapMs = gap
        if (!entry.behindLoader && gap > worstInPlayColdDrawGapMs) worstInPlayColdDrawGapMs = gap
      }
      entry.frames++
      if (entry.frames >= COLD_DRAW_FOLLOW_FRAMES) pendingColdDraws--
    }
  }

  const isHeld = (tNow: number): boolean => {
    if (activeHolds.size > 0) {
      for (const [id, h] of activeHolds) {
        if (tNow >= h.expiresAt) {
          activeHolds.delete(id)
          if (h.expiresAt > lastHoldEndedAt) lastHoldEndedAt = h.expiresAt
        }
      }
      if (activeHolds.size > 0) return true
    }
    if (tNow < holdUntil) return true
    if (holdUntil > 0 && holdUntil > lastHoldEndedAt) lastHoldEndedAt = holdUntil
    return false
  }

  const recordFrameStall = (
    stallMs: number,
    endMs: number,
    p: ReturnType<RecorderDeps['perf']>,
    rawPerf?: TimingSample,
    frameGapMs = stallMs,
    stepDt?: number,
  ) => {
    stalls++
    const measured = rawPerf?.timeline?.read(endMs - stallMs, endMs)
    const rawCpuMs = measured ? Object.values(measured).reduce((sum, ms) => sum + ms, 0) : rawPerf?.rawCpuMs ?? p.rawCpuMs
    const lapsSrc = measured ?? rawPerf?.laps ?? p.laps
    let longestLap = '', longestMs = 0
    let lapsDetail: Record<string, number> | undefined
    if (lapsSrc) {
      const picked: Record<string, number> = {}
      for (const k of ['update', 'street', 'fallOn', 'draw', 'present'] as const) {
        const v = lapsSrc[k]
        if (typeof v === 'number' && Number.isFinite(v)) picked[k] = r1(v)
      }
      for (const [k, v] of Object.entries(lapsSrc)) {
        if (measured && v > longestMs) { longestLap = k; longestMs = v }
        if (!(k in picked) && typeof v === 'number' && Number.isFinite(v) && v >= 0.5) picked[k] = r1(v)
      }
      if (Object.keys(picked).length) lapsDetail = picked
    }
    // A long `steer`, `draw`, or `overlay` says which of its parts was long (#1658/#1924).
    if ((lapsSrc?.steer ?? 0) > STEER_DETAIL_MS) {
      for (const [k, v] of Object.entries(rawPerf?.steerParts?.read(endMs - stallMs, endMs) ?? {})) {
        if (v >= 0.5) (lapsDetail ??= {})[`steer.${k}`] = r1(v)
      }
    }
    if ((lapsSrc?.draw ?? 0) > DRAW_DETAIL_MS) {
      for (const [k, v] of Object.entries(rawPerf?.drawParts?.read(endMs - stallMs, endMs) ?? {})) {
        if (v >= 0.5) (lapsDetail ??= {})[`draw.${k}`] = r1(v)
      }
    }
    if ((lapsSrc?.overlay ?? 0) > OVERLAY_DETAIL_MS) {
      for (const [k, v] of Object.entries(rawPerf?.overlayParts?.read(endMs - stallMs, endMs) ?? {})) {
        if (v >= 0.5) (lapsDetail ??= {})[`overlay.${k}`] = r1(v)
      }
    }
    // What else was busy in the gap (#1736): compiles, shader modules, uploads, long tasks, wasm growth.
    // The gap is between frame timestamps (`now`), so it is blamed over exactly that span, not up to the call.
    // Choose from the full ring before truncating the report. Parallel
    // async compiles can otherwise crowd a blocking call out of the top four.
    const culprits: TimingCulprit[] = blameWindow(endMs - stallMs, endMs, Infinity)
    const outsideFrameMs = measured ? Math.max(0, stallMs - (rawCpuMs ?? 0)) : undefined
    const queue = rawPerf?.queue
    let queueWaitMs: number | undefined
    if (queue && queue.depth > 0) {
      // A delayed callback also includes browser scheduling. Clip to this gap for blame, keep
      // full latency (or elapsed time for a pending fence) separately, never as a CPU lap.
      const end = queue.endMs ?? endMs
      const overlap = Math.min(end, endMs) - Math.max(queue.startMs, endMs - stallMs)
      if (overlap >= 1) {
        queueWaitMs = r1(end - queue.startMs)
        culprits.push({ kind: 'gpu-queue', name: queue.endMs === null ? 'pending' : 'fence', ms: queueWaitMs, overlapMs: r1(overlap) })
        culprits.sort((a, b) => b.overlapMs - a.overlapMs)
      }
    }
    // Two frames can be queued, so a first use shows up to a second before the gap it causes (#1658).
    const firstUse = firstUsesIn(endMs - stallMs - FIRST_USE_LOOKBACK_MS, endMs)
    // A promise can span unrelated blocking work. Prefer a measured block or frame lap,
    // then the longest async overlap. A routine short fence cannot explain an external stall.
    const blocking = culprits.filter(c => c.kind !== 'async-compile' && c.kind !== 'gpu-queue')
    const wait = culprits.find(c => c.kind === 'async-compile' || (c.kind === 'gpu-queue' && c.overlapMs > (outsideFrameMs ?? stallMs) / 2))
    const broadestMs = Math.max(longestMs, blocking[0]?.overlapMs ?? 0, wait?.overlapMs ?? 0)
    const specific = blocking.find(c => c.kind !== 'longtask' && c.overlapMs > broadestMs / 2)
    const top = specific ?? blocking[0]
    const frameLeads = !specific && longestMs > (outsideFrameMs ?? 0) && longestMs >= (top?.overlapMs ?? 0)
    // A small upload or worker message does not outweigh a wait spanning the gap.
    const lead = wait && wait.overlapMs > 2 * (top?.overlapMs ?? 0) ? wait : top
    if (culprits.length > 4) {
      if (!frameLeads && lead && culprits.indexOf(lead) >= 4) culprits[3] = lead
      culprits.length = 4
    }
    const culprit = frameLeads ? `frame ${longestLap}` : lead ? culpritName(lead) : 'unknown'
    // (A worker's answer: what the worker ran for it and how long the step was out, beside what reading it cost here.)
    const answer = !frameLeads && lead && 'workerMs' in lead
      ? `, worker ran ${lead.workerMs} ms${lead.waitedMs === undefined ? '' : `, step out ${Math.round(lead.waitedMs)} ms`}` : ''
    const overlapMs = frameLeads ? longestMs : lead?.overlapMs
    const behindLoader = opts.behindLoader?.(endMs - stallMs) ?? false
    const gate = behindLoader ? bootGate : playGate
    let hasNewFirstUse = false
    for (let i = 0; i < firstUse.length; i++) {
      if (!reportedFirstUses.has(firstUse[i])) { hasNewFirstUse = true; break }
    }
    const sinceLast = endMs - gate.lastAtMs
    // True sliding 5 s window cap: once `STALL_BURST_MAX` stalls have fired within the last 5 s, hold until the oldest ages out.
    const burstFull = gate.burstCount >= STALL_BURST_MAX && (endMs - gate.burstAt[gate.burstHead]) < STALL_BURST_WINDOW_MS
    const cooldownExpired = !(sinceLast < STALL_COOLDOWN_MS)
    const escalates = stallMs > gate.windowMaxMs * STALL_ESCALATION_RATIO
    const allow = !burstFull && (cooldownExpired || hasNewFirstUse || escalates)
    // Pass 0 when allowed and Infinity when suppressed so recorder.ts enforces timingProbe's single rAF-clock decision
    // instead of mixing callback-time `performance.now()` against rAF `endMs` (#1658/#1924).
    const cooldownMs = allow ? 0 : Infinity
    const frameDropped = typeof stepDt === 'number' && Number.isFinite(stepDt) && stepDt >= 0 ? Math.max(0, stallMs / 1000 - stepDt) : 0
    const perfDropped = typeof p.droppedSeconds === 'number' && Number.isFinite(p.droppedSeconds) && p.droppedSeconds > 0 ? p.droppedSeconds : 0
    const droppedSeconds = Math.max(perfDropped, frameDropped)
    const pushed = opts.pushAnomaly(
      'frame_stall',
      'medium',
      `Frame stall ${Math.round(stallMs)} ms (gpu ${p.gpuMs.toFixed(1)} ms, bodies ${p.bodies}; ${overlapMs !== undefined ? `${culprit} ${Math.round(overlapMs)} ms${answer}` : 'culprit unknown'})`,
      {
        ...(frameGapMs > stallMs ? { frameGapMs: r1(frameGapMs) } : {}),
        behindLoader,
        gpuIntervalMs,
        gapMs: r1(stallMs), gpuMs: r1(p.gpuMs), cpuMs: r1(p.cpuMs),
        ...(droppedSeconds > 0 ? { dropped_seconds: r3(droppedSeconds) } : {}),
        culprit,
        ...(queueWaitMs !== undefined && queue ? { queueWaitMs, gpuInFlight: queue.depth } : {}),
        ...(outsideFrameMs !== undefined ? { outsideFrameMs: r1(outsideFrameMs) } : {}),
        ...(longestLap ? { longestLap } : {}),
        ...(culprits.length ? { culprits } : {}),
        ...(firstUse.length ? { firstUse } : {}),
        ...(rawCpuMs !== undefined && Number.isFinite(rawCpuMs) ? { rawCpuMs: r1(rawCpuMs) } : {}),
        ...(p.workCpuMs !== undefined ? { workCpuMs: r1(p.workCpuMs) } : {}),
        ...(p.presentWaitMs !== undefined ? { presentWaitMs: r1(p.presentWaitMs) } : {}),
        ...(lapsDetail ? { laps: lapsDetail } : {}),
        scale: r2(p.scale), bodies: p.bodies, loose: p.loose,
      },
      opts.playerCell(),
      'frame_stall',
      cooldownMs,
    )
    if (pushed) {
      gate.windowMaxMs = cooldownExpired ? stallMs : Math.max(gate.windowMaxMs, stallMs)
      gate.lastAtMs = endMs
      gate.burstAt[gate.burstHead] = endMs
      gate.burstHead = gate.burstHead + 1 === STALL_BURST_MAX ? 0 : gate.burstHead + 1
      if (gate.burstCount < STALL_BURST_MAX) gate.burstCount++
      for (let i = 0; i < firstUse.length; i++) reportedFirstUses.add(firstUse[i])
    }
  }

  const measureActive = (
    ms: number, end: number, frameGapMs: number,
    p: ReturnType<RecorderDeps['perf']>, rawPerf?: TimingSample, stepDt?: number,
  ) => {
    if (ms > worstGapMs) worstGapMs = ms
    if (ms > STALL_MS && end - opts.startedMs > 3000) recordFrameStall(ms, end, p, rawPerf, frameGapMs, stepDt)
  }

  const judgeFrameRate = (p: ReturnType<RecorderDeps['perf']>) => {
    let n = 0
    let spanMs = 0
    let i = lowHead
    while (n < lowCount && spanMs < LOW_FPS_WINDOW_MS) {
      i = i === 0 ? LOW_FPS_RING - 1 : i - 1
      const g = lowRing[i]
      lowScratch[n++] = g
      spanMs += g
    }
    if (n < LOW_FPS_MIN_FRAMES || (spanMs < LOW_FPS_WINDOW_MS && n < LOW_FPS_RING)) return
    const medianMs = selectKth(lowScratch, n, n >> 1)
    const targetFps = targetFpsOf(p.targetFps)
    if (!(medianMs > (LOW_FPS_RATIO * 1000) / targetFps)) return
    const fps = Math.round(1000 / medianMs)
    const windowS = r1(spanMs / 1000)
    opts.pushAnomaly(
      'low_frame_rate',
      'high',
      `Low frame rate: ${fps} fps over ${windowS} s of play (target ${Math.round(targetFps)}, gpu ${p.gpuMs.toFixed(1)} ms, cpu ${p.cpuMs.toFixed(1)} ms, scale ${p.scale.toFixed(2)})`,
      {
        fpsP50: fps, targetFps: r1(targetFps), windowS, gpuMs: r1(p.gpuMs), cpuMs: r1(p.cpuMs), scale: r2(p.scale),
        graphics: opts.settings().graphics, governor: governorOf(opts.governor?.()),
      },
      opts.playerCell(),
      'low_frame_rate',
      LOW_FPS_COOLDOWN_MS,
    )
  }

  return {
    name: 'timing',
    get attached() { return attached },
    get frames() { return frames },
    get stalls() { return stalls },
    get worstGapMs() { return worstGapMs },
    get hiddenUntil() { return hiddenUntil },

    attach() {
      attached = true
    },

    dispose() {
      attached = false
      pauses.length = 0
      wasPaused = false
      activeHolds.clear()
      holdUntil = 0
      holdSpanned = false
      lastHoldEndedAt = -Infinity
      resetStallGate(bootGate)
      resetStallGate(playGate)
      reportedFirstUses.clear()
      coldDrawTracks.length = 0
      pendingColdDraws = 0
      inPlayColdDraws = 0
      worstInPlayColdDrawGapMs = 0
    },

    pauseChanged(paused, at) {
      if (paused !== (pauses.at(-1)?.paused ?? wasPaused)) pauses.push({ paused, at })
    },

    suppressHidden(untilMs, isHidden) {
      hidden = isHidden
      hiddenUntil = untilMs
    },

    noteColdDraw(pipeline, atMs, t) {
      const boot = opts.behindLoader?.(atMs) ?? false
      if (!boot) inPlayColdDraws++
      const gap: ColdDrawGap = { t, pipeline, maxGapMs: 0, frames: 0, ...(boot ? { behindLoader: true } : {}) }
      coldDrawTracks.push({ atMs, gap })
      pendingColdDraws++
      if (coldDrawTracks.length > COLD_DRAW_GAPS_MAX) {
        const dropped = coldDrawTracks.shift()
        if (dropped && dropped.gap.frames < COLD_DRAW_FOLLOW_FRAMES) pendingColdDraws = Math.max(0, pendingColdDraws - 1)
      }
    },

    coldDrawGapsSnapshot() {
      return coldDrawTracks.map((tr) => ({ ...tr.gap }))
    },

    sampleFrame(gapMs, now, p, rawPerf, stepDt) {
      frames++
      gpuIntervalMs = rawPerf?.queue?.gpuIntervalMs ?? null
      const paused = p.paused || p.mapOpen
      const interrupted = pauses.length > 0
      // Without a timestamp we cannot split a legacy menu transition.
      const unknownEdge = !interrupted && paused !== wasPaused
      if (!interrupted) wasPaused = paused
      // A delayed refresh may span both the hidden interval and a real
      // foreground stall. Suppress only the time through the resume grace.
      let from = now - gapMs
      if (hiddenUntil > 0) from = Math.max(from, hiddenUntil)
      let skip = hidden || p.resting || unknownEdge
      if (activeHolds.size > 0 || holdUntil > 0 || holdSpanned) {
        const held = isHeld(performance.now())
        if (holdSpanned) from = Math.max(from, lastHoldEndedAt)
        holdSpanned = held
        if (held) skip = true
        else holdUntil = 0
      }
      if (interrupted || from > now - gapMs) {
        let activeMaxMs = 0
        while (pauses.length && pauses[0].at <= now) {
          const edge = pauses.shift()!
          if (!skip && !wasPaused && edge.at > from) {
            const sliceMs = edge.at - from
            if (sliceMs > activeMaxMs) activeMaxMs = sliceMs
            measureActive(sliceMs, edge.at, gapMs, p, rawPerf, stepDt)
          }
          wasPaused = edge.paused
          from = Math.max(from, edge.at)
        }
        if (!skip && !wasPaused && now > from) {
          const sliceMs = now - from
          if (sliceMs > activeMaxMs) activeMaxMs = sliceMs
          measureActive(sliceMs, now, gapMs, p, rawPerf, stepDt)
        }
        if (pendingColdDraws > 0 && activeMaxMs > 0) observeColdDrawGap(activeMaxMs, now)
        return // Partial frames do not belong in the frame-rate distribution.
      }
      if (skip || paused) return
      measureActive(gapMs, now, gapMs, p, rawPerf, stepDt)
      if (pendingColdDraws > 0 && gapMs > 0) observeColdDrawGap(gapMs, now)
      gapRing[gapHead] = gapMs
      gapHead = gapHead + 1 === GAPS_MAX ? 0 : gapHead + 1
      if (gapCount < GAPS_MAX) gapCount++
      if (gapMs >= 0 && gapMs <= LOW_FPS_LONG_MS) {
        lowRing[lowHead] = gapMs
        lowHead = lowHead + 1 === LOW_FPS_RING ? 0 : lowHead + 1
        if (lowCount < LOW_FPS_RING) lowCount++
      }
      if (now - lowJudgedAt >= LOW_FPS_EVERY_MS && now - opts.startedMs > LOW_FPS_WINDOW_MS) {
        lowJudgedAt = now
        judgeFrameRate(p)
      }
    },

    beginHold(reason = 'harness', maxMs = 15_000) {
      const id = nextHoldId++
      const tNow = performance.now()
      const clamped = Math.max(0, Math.min(60_000, Number.isFinite(maxMs) ? maxMs : 15_000))
      activeHolds.set(id, { reason, expiresAt: tNow + clamped })
      holdSpanned = true
      opts.pushEvent('hold:begin', { id, reason })
      return id
    },

    endHold(id) {
      const tNow = performance.now()
      if (id === undefined) {
        if (activeHolds.size > 0 || holdUntil > tNow) {
          activeHolds.clear()
          holdUntil = 0
          lastHoldEndedAt = tNow
          holdSpanned = true
        }
        return
      }
      if (activeHolds.delete(id)) {
        if (activeHolds.size === 0) lastHoldEndedAt = tNow
        holdSpanned = true
        opts.pushEvent('hold:end', { id })
      }
    },

    hold(ms, reason = 'harness') {
      const clamped = Math.max(0, Math.min(60_000, Number.isFinite(ms) ? ms : 0))
      if (clamped <= 0) return
      const until = performance.now() + clamped
      if (until > holdUntil) holdUntil = until
      holdSpanned = true
      opts.pushEvent('hold:timed', { ms: Math.round(clamped), reason })
    },

    summaryTiming() {
      let p50Gap = 16.7
      let p95Gap = 16.7
      if (gapCount > 0) {
        for (let i = 0; i < gapCount; i++) gapScratch[i] = gapRing[i]
        p50Gap = selectKth(gapScratch, gapCount, gapCount >> 1)
        p95Gap = selectKth(gapScratch, gapCount, Math.floor(gapCount * 0.95))
      }
      return {
        frames,
        stalls,
        gpuIntervalMs,
        worstGapMs: r1(worstGapMs),
        fpsP50: p50Gap > 0 ? Math.round(1000 / p50Gap) : 0,
        fpsP95: p95Gap > 0 ? Math.round(1000 / p95Gap) : 0,
        coldDraws: inPlayColdDraws,
        worstColdDrawGapMs: worstInPlayColdDrawGapMs,
      }
    },

    clear() {
      gapHead = 0
      gapCount = 0
      lowHead = 0
      lowCount = 0
      lowJudgedAt = -Infinity
      gpuIntervalMs = null
      frames = 0
      stalls = 0
      worstGapMs = 0
      pauses.length = 0
      wasPaused = false
      activeHolds.clear()
      holdUntil = 0
      holdSpanned = false
      lastHoldEndedAt = -Infinity
      resetStallGate(bootGate)
      resetStallGate(playGate)
      reportedFirstUses.clear()
      coldDrawTracks.length = 0
      pendingColdDraws = 0
      inPlayColdDraws = 0
      worstInPlayColdDrawGapMs = 0
    },
  }
}
