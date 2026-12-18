// Frame timing, stall suppression holds, and low-frame-rate probe (#1686).
// Keeps steady-state per-frame sampling allocation-free via pre-allocated Float32Array rings and hoisted stall handler.
import type { GovernorFacts, RecorderDeps } from '../recorder.ts'
import { r1, r2, type PushAnomalyFn, type PushEventFn, type RecorderProbe } from './shared.ts'
import { blameWindow, culpritName, firstUsesIn, STEER_DETAIL_MS, type FrameSample, type StallCulprit } from '../stall-blame.ts'

/** How far before a stall's gap a first use still counts, ms. */
const FIRST_USE_LOOKBACK_MS = 1000
export const GAPS_MAX = 600
export const STALL_MS = 150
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
type TimingCulprit = Omit<StallCulprit, 'kind'> & { kind: StallCulprit['kind'] | 'gpu-queue' }
type TimingSample = FrameSample & { readonly queue?: QueueSample }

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
  ): void
  pauseChanged(paused: boolean, at: number): void
  suppressHidden(untilMs: number, hidden: boolean): void
  beginHold(reason?: string, maxMs?: number): number
  endHold(id?: number): void
  hold(ms: number, reason?: string): void
  summaryTiming(): { gpuIntervalMs: number | null; fpsP50: number; fpsP95: number; worstGapMs: number; stalls: number; frames: number }
  clear(): void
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
    // A long `steer` says which of its parts was long (#1658: 129 ms on an iPhone, with nothing to say where).
    if ((lapsSrc?.steer ?? 0) > STEER_DETAIL_MS) {
      for (const [k, v] of Object.entries(rawPerf?.steerParts?.read(endMs - stallMs, endMs) ?? {})) {
        if (v >= 0.5) (lapsDetail ??= {})[`steer.${k}`] = r1(v)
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
    opts.pushAnomaly(
      'frame_stall',
      'medium',
      `Frame stall ${Math.round(stallMs)} ms (gpu ${p.gpuMs.toFixed(1)} ms, bodies ${p.bodies}; ${overlapMs !== undefined ? `${culprit} ${Math.round(overlapMs)} ms${answer}` : 'culprit unknown'})`,
      {
        ...(frameGapMs > stallMs ? { frameGapMs: r1(frameGapMs) } : {}),
        behindLoader: opts.behindLoader?.(endMs - stallMs) ?? false,
        gpuIntervalMs,
        gapMs: r1(stallMs), gpuMs: r1(p.gpuMs), cpuMs: r1(p.cpuMs),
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
      5000,
    )
  }

  const measureActive = (
    ms: number, end: number, frameGapMs: number,
    p: ReturnType<RecorderDeps['perf']>, rawPerf?: TimingSample,
  ) => {
    if (ms > worstGapMs) worstGapMs = ms
    if (ms > STALL_MS && end - opts.startedMs > 3000) recordFrameStall(ms, end, p, rawPerf, frameGapMs)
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
    },

    pauseChanged(paused, at) {
      if (paused !== (pauses.at(-1)?.paused ?? wasPaused)) pauses.push({ paused, at })
    },

    suppressHidden(untilMs, isHidden) {
      hidden = isHidden
      hiddenUntil = untilMs
    },

    sampleFrame(gapMs, now, p, rawPerf) {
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
        while (pauses.length && pauses[0].at <= now) {
          const edge = pauses.shift()!
          if (!skip && !wasPaused && edge.at > from) measureActive(edge.at - from, edge.at, gapMs, p, rawPerf)
          wasPaused = edge.paused
          from = Math.max(from, edge.at)
        }
        if (!skip && !wasPaused && now > from) measureActive(now - from, now, gapMs, p, rawPerf)
        return // Partial frames do not belong in the frame-rate distribution.
      }
      if (skip || paused) return
      measureActive(gapMs, now, gapMs, p, rawPerf)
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
    },
  }
}
