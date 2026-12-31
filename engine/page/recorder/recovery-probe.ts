// Crash black-box heartbeat, page lifecycle, Web Lock, beacon trimming, and device recovery probe (#1686).
// Owns `document` visibilitychange, `window` pagehide/pageshow/online listeners, deferred heartbeat/online timers,
// and per-session Web Locks with clean disposal and atomic rollback on partial install failure.
import { selectPriorityAnomalies } from '../feedback-queue.ts'
import type {
  Anomaly,
  CrashBreadcrumb,
  CrashEvent,
  CrashMemory,
  MemorySample,
  RecorderDeps,
  SessionTrace,
} from '../recorder.ts'
import {
  cellToGeo,
  installHooksAtomic,
  listenHook,
  r1,
  r2,
  type EventTargetLike,
  type PushAnomalyFn,
  type PushEventFn,
  type RecorderProbe,
} from './shared.ts'

export const CRASH_STORAGE_KEY = 'vw.crashbox.v1'
export const CRASH_HEARTBEAT_MS = 2000 // 0.5 Hz crash black-box heartbeat (#255)
export const CRASH_EVENTS_MAX = 20
export const CRASH_MAX_AGE_MS = 24 * 3600_000
const CRASH_MAX_BYTES = 8192
/**
 * How much the memory the crash box can see (Wasm memories and the GPU ledger) may grow past the last breadcrumb before
 * one is written at once (#707).
 */
export const CRASH_MEMORY_JUMP_BYTES = 64 << 20
export const CRASH_MEMORY_WATCH_MS = 250

// (`targets_grown`, #1733: a turned phone reallocates every screen target in one frame, and iOS can end the tab inside
// that frame, before the next heartbeat or memory watch would have written; it is written before the textures are made.)
const IMMEDIATE_CRASH_EVENTS = new Set(['settings_opened', 'graphics_changed', 'device_lost', 'device_recovered', 'error', 'unhandledrejection', 'cold_draw', 'targets_grown'])
const PROMPT_CRASH_EVENTS = new Set(['blast', 'crash', 'scale_changed', 'gpu_fault', 'worker_lost', 'settings_closed', 'reset', 'garage_phase', 'latePipelineCompile', 'resize'])
export const NOTABLE_CRASH_EVENTS: ReadonlySet<string> = new Set([
  'blast', 'crash', 'settings_opened', 'settings_closed', 'graphics_changed', 'scale_changed',
  'device_lost', 'device_recovered', 'gpu_fault', 'worker_lost', 'error', 'unhandledrejection', 'mount', 'dismount',
  'reset', 'feedback', 'summon', 'visibility', 'memory_pressure', 'map_opened',
  'garage_phase', 'garage',
  'cold_draw',
  'latePipelineCompile',
  'resize', 'targets_grown',
])

const utf8Encoder = new TextEncoder()
const utf8Bytes = (s: string): number => utf8Encoder.encode(s).byteLength

/**
 * Progressively trims a `SessionTrace` so its UTF-8 JSON representation fits inside the browser
 * `sendBeacon` / `keepalive` 64 KiB cap (default 60_000 bytes), including anomaly stacks and details (#395).
 */
export function fitBeaconPayload(trace: SessionTrace, maxBytes = 60_000): { body: string; bytes: number; trimmed: boolean } {
  let body = JSON.stringify(trace)
  let bytes = utf8Bytes(body)
  if (bytes <= maxBytes) return { body, bytes, trimmed: false }

  const trimAnomaly = (a: Anomaly, mode: 'stack' | 'compact'): Anomaly => {
    const d = a.detail && typeof a.detail === 'object' ? a.detail : {}
    if (mode === 'stack') {
      const next: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(d)) {
        if (k === 'stack' && typeof v === 'string') next[k] = v.slice(0, 400)
        else if (k === 'breadcrumb' && a.kind !== 'unclean_exit') continue
        else if (typeof v === 'string' && v.length > 500) next[k] = v.slice(0, 500)
        else next[k] = v
      }
      return { ...a, detail: next }
    }
    const next: Record<string, unknown> = {}
    for (const k of ['gapMs', 'gpuIntervalMs', 'message', 'reason', 'which', 'cause', 'previousSessionId', 'lost', 'hidden', 'subtype', 'deviceLost']) {
      if (d[k] !== undefined) {
        const v = d[k]
        next[k] = typeof v === 'string' ? v.slice(0, 160) : v
      }
    }
    return {
      id: a.id,
      t: a.t,
      at: a.at,
      kind: a.kind,
      behindLoader: a.behindLoader,
      severity: a.severity,
      summary: a.summary.slice(0, 160),
      ...(a.where ? { where: a.where } : {}),
      detail: next,
    }
  }

  const stages: Array<() => Record<string, unknown>> = [
    () => ({ ...trace, keyframes: trace.keyframes.slice(-25), events: trace.events.slice(-60) }),
    () => ({
      ...trace,
      keyframes: trace.keyframes.slice(-8),
      events: trace.events.slice(-30),
      edits: trace.edits.slice(-30),
      anomalies: trace.anomalies.map((a) => trimAnomaly(a, 'stack')),
    }),
    () => ({
      ...trace,
      keyframes: trace.keyframes.slice(-2),
      events: trace.events.slice(-10),
      edits: trace.edits.slice(-10),
      diagnostics: undefined,
      anomalies: selectPriorityAnomalies(trace.anomalies, 40).map((a) => trimAnomaly(a, 'compact')),
    }),
    () => ({
      version: trace.version,
      kind: trace.kind,
      sessionId: trace.sessionId,
      startedAt: trace.startedAt,
      capturedAt: trace.capturedAt,
      reason: trace.reason,
      ...(trace.tags ? { tags: trace.tags } : {}),
      meta: { url: trace.meta.url, build: trace.meta.build, release: trace.meta.release, bay: trace.meta.bay, localRealm: trace.meta.localRealm, viewport: trace.meta.viewport, dpr: trace.meta.dpr, env: {}, settings: trace.meta.settings, gpu: trace.meta.gpu, governor: trace.meta.governor, targetFps: trace.meta.targetFps, resolution: trace.meta.resolution,
        loaderDismissedAtMs: trace.meta.loaderDismissedAtMs, inFlightAtDismiss: trace.meta.inFlightAtDismiss,
        completedAfterDismiss: trace.meta.completedAfterDismiss, completedAfterDismissLabels: trace.meta.completedAfterDismissLabels },
      summary: trace.summary,
      keyframes: [],
      events: trace.events.slice(-5),
      edits: [],
      anomalies: selectPriorityAnomalies(trace.anomalies, 20).map((a) => trimAnomaly(a, 'compact')),
      ...(trace.previousCrash ? { previousCrash: { ...trace.previousCrash, events: trace.previousCrash.events.slice(-5) } } : {}),
    }),
  ]

  for (const build of stages) {
    body = JSON.stringify(build())
    bytes = utf8Bytes(body)
    if (bytes <= maxBytes) return { body, bytes, trimmed: true }
  }
  const minimal = {
    version: trace.version,
    kind: trace.kind,
    sessionId: trace.sessionId,
    startedAt: trace.startedAt,
    capturedAt: trace.capturedAt,
    reason: trace.reason,
    ...(trace.tags ? { tags: trace.tags } : {}),
    summary: trace.summary,
    keyframes: [],
    events: [],
    edits: [],
    anomalies: selectPriorityAnomalies(trace.anomalies, 5).map((a) => trimAnomaly(a, 'compact')),
    ...(trace.previousCrash ? { previousCrash: { ...trace.previousCrash, events: trace.previousCrash.events.slice(-3) } } : {}),
  }
  body = JSON.stringify(minimal)
  bytes = utf8Bytes(body)
  if (bytes > maxBytes && minimal.previousCrash) {
    body = JSON.stringify({ ...minimal, previousCrash: undefined })
    bytes = utf8Bytes(body)
  }
  return { body, bytes, trimmed: true }
}

const formatHiddenDuration = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0s'
  if (seconds < 60) return `${r1(seconds)}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  return `${r1(seconds / 3600)}h`
}

const compactCrashData = (data?: Record<string, unknown>): Record<string, unknown> | undefined => {
  if (!data) return undefined
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue
    if (typeof v === 'string') out[k] = v.slice(0, k === 'stack' ? 360 : 180)
    else if (typeof v === 'number') out[k] = Number.isFinite(v) ? r2(v) : null
    else if (typeof v === 'boolean' || v === null) out[k] = v
    else if (Array.isArray(v) && v.length <= 4 && v.every((x) => typeof x === 'number' && Number.isFinite(x))) out[k] = v.map(r1)
    else continue
    if (++count >= 6) break
  }
  return count > 0 ? out : undefined
}

export interface DocumentLike extends EventTargetLike {
  readonly hidden?: boolean
  readonly visibilityState?: string
}

export interface RecoveryProbeOptions {
  sessionId: string
  startedEpochMs: number
  startedMs: number
  deps: RecorderDeps
  releaseReady: Promise<void>
  getReleaseSha: () => string | null
  isEnabled: () => boolean
  nowT: () => number
  playerCell: () => [number, number, number]
  readMemorySample: () => MemorySample | null
  getBlasts: () => number
  getNearbyCarsCount: () => number
  getFrames: () => number
  getLastFlushedFrames: () => number
  getAnomalyCount: () => number
  hasFeedbackQueue: boolean
  flushSession: (reason: string, beacon: boolean) => Promise<boolean>
  flushFeedbackQueue: () => Promise<{ sent: number; remaining: number }>
  onRecordRecoveredAnomaly: (anomaly: Anomaly) => void
  onVisibilityChange: (hidden: boolean, perfNow: number) => void
  onPageHideCancelDeferred: () => void
  pushEvent: PushEventFn
  pushAnomaly: PushAnomalyFn
  windowTarget?: EventTargetLike | null
  documentTarget?: DocumentLike | null
}

export interface RecoveryProbe extends RecorderProbe {
  readonly hasStorage: boolean
  readonly heartbeatIntervalMs: number
  readonly recoveredCrash: CrashBreadcrumb | null
  readonly crashBreadcrumb: CrashBreadcrumb | null
  readonly heartbeats: number
  readonly pageClosed: boolean
  readonly pageHidden: boolean
  readonly deviceLostInfo: { reason: string; message?: string } | null
  readonly lastHeartbeatMs: number
  readonly lastMemoryWatchMs: number
  readonly crumbMemoryBytes: number
  setEnabled(v: boolean): void
  pushCrashEvent(kind: string, data?: Record<string, unknown>): void
  writeBreadcrumb(clean: boolean): void
  scheduleBreadcrumb(): void
  cancelTimers(): void
  onHeartbeatDue(now: number): void
  checkMemoryJump(now: number): void
  onDeviceLost(info: { reason: string; message?: string }): void
  onDeviceRecovered(info?: { reason?: string; attempt?: number }): void
  runBootRecovery(nextAnomalyId: () => string): void
  clear(): void
}

export function createRecoveryProbe(opts: RecoveryProbeOptions): RecoveryProbe {
  const { deps, sessionId, startedEpochMs, startedMs } = opts
  let attached = false
  let cleanup: (() => void) | null = null
  let lifeEpoch = 0

  const crashBoxEnabled = deps.crashBlackbox !== false && (deps.crashBlackbox === true || deps.crashState !== undefined || deps.storage !== undefined)
  const crashStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = (() => {
    if (!crashBoxEnabled) return null
    if (deps.storage !== undefined) return deps.storage
    try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
  })()

  const heartbeatIntervalMs = Math.max(100, Number.isFinite(deps.heartbeatMs) ? deps.heartbeatMs! : CRASH_HEARTBEAT_MS)
  const crashEvents: CrashEvent[] = []
  let recoveredCrash: CrashBreadcrumb | null = null
  let lastCrashBreadcrumb: CrashBreadcrumb | null = null
  let heartbeatSeq = 0
  let lastHeartbeatMs = -Infinity
  let lastHeartbeatWriteMs = -Infinity
  let crumbMemoryBytes = 0
  let lastMemoryWatchMs = -Infinity
  const deferBreadcrumb = typeof setTimeout === 'function' && (deps.deferPeriodic ?? !deps.storage)
  let breadcrumbTimer: ReturnType<typeof setTimeout> | null = null
  let onlineFlushTimer: ReturnType<typeof setTimeout> | null = null

  const docObjDefault = (): DocumentLike | null =>
    opts.documentTarget !== undefined ? opts.documentTarget : (typeof document !== 'undefined' ? document : null)

  let pageClosed = false
  let pageHidden = Boolean(docObjDefault()?.hidden)
  let hiddenAtEpochMs: number | null = pageHidden ? Date.now() : null
  let deviceLostInfo: { reason: string; message?: string } | null = null
  let lockGen = 0
  let lockActive = false
  let releaseTabLock: (() => void) | null = null
  const tabLockName = `vw.tab.${sessionId}`
  const tabLocks: NonNullable<RecorderDeps['locks']> | null = deps.locks !== undefined
    ? deps.locks
    : (typeof navigator !== 'undefined' ? ((navigator as Navigator & { locks?: RecorderDeps['locks'] }).locks ?? null) : null)

  const acquireTabLock = () => {
    if (!crashStorage || !tabLocks?.request || lockActive) return
    const gen = ++lockGen
    lockActive = true
    try {
      void tabLocks.request(tabLockName, () => (gen !== lockGen
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
          if (gen !== lockGen) { resolve(); return }
          releaseTabLock = resolve
        }))).finally(() => { if (gen === lockGen) lockActive = false })
    } catch {
      if (gen === lockGen) lockActive = false
    }
  }

  const dropTabLock = () => {
    lockGen++
    lockActive = false
    releaseTabLock?.()
    releaseTabLock = null
  }

  const cancelTimers = () => {
    if (breadcrumbTimer !== null) {
      clearTimeout(breadcrumbTimer)
      breadcrumbTimer = null
    }
    if (onlineFlushTimer !== null) {
      clearTimeout(onlineFlushTimer)
      onlineFlushTimer = null
    }
  }

  const buildBreadcrumb = (clean: boolean): CrashBreadcrumb => {
    const p = deps.perf()
    const s = deps.settings()
    const cs = deps.crashState?.()
    const mem = opts.readMemorySample()
    const c = opts.playerCell()
    const riding = deps.alive.riding
    const mode: 'flying' | 'foot' | 'riding' = riding ? 'riding' : deps.me.on ? 'foot' : 'flying'
    const pageWasm = cs?.pageWasm ?? 0
    const moverWasm = cs?.moverWasm ?? 0
    const makerWasm = cs?.makerWasm ? cs.makerWasm.slice(0, 16) : []
    const pagedWasm = cs?.pagedWasm ?? 0
    let totalWasm = pageWasm + moverWasm + pagedWasm
    for (let i = 0; i < makerWasm.length; i++) totalWasm += makerWasm[i]
    const g = cs?.gpu
    const memory: CrashMemory = {
      pageWasm,
      moverWasm,
      makerWasm,
      ...(pagedWasm > 0 ? { pagedWasm } : {}),
      totalWasm,
      ...(mem ? { jsHeap: { used: mem.usedJSHeapSize, total: mem.totalJSHeapSize, limit: mem.jsHeapSizeLimit } } : {}),
      ...(g ? { gpu: { bufBytes: g.bufferBytes, texBytes: g.textureBytes, totalBytes: g.totalBytes, bufs: g.buffers, texs: g.textures, peakBytes: g.peakBytes } } : {}),
    }
    const nowEpoch = Date.now()
    const cell: [number, number, number] = [
      Number.isFinite(c[0]) ? Math.round(c[0]) : 0,
      Number.isFinite(c[1]) ? Math.round(c[1]) : 0,
      Number.isFinite(c[2]) ? Math.round(c[2]) : 0,
    ]
    return {
      v: 1,
      behindLoader: deps.pipelineRegistry?.().loaderDismissedAtMs === null,
      sessionId,
      release: opts.getReleaseSha(),
      startedAt: startedEpochMs,
      at: nowEpoch,
      uptimeS: r1((performance.now() - startedMs) / 1000),
      seq: heartbeatSeq,
      clean: deviceLostInfo ? false : clean,
      ...(pageHidden && !clean ? { hidden: true, ...(hiddenAtEpochMs !== null ? { hiddenAt: hiddenAtEpochMs } : {}) } : {}),
      ...(deviceLostInfo ? { lost: deviceLostInfo } : {}),
      mode,
      pos: [r1(cell[0] / 10), r1(cell[1] / 10), r1(cell[2] / 10)],
      cell,
      street: (deps.whereLabel() || '').slice(0, 80),
      ui: {
        settings: Boolean(cs?.settingsOpen),
        map: Boolean(p.mapOpen),
        feedback: Boolean(cs?.feedbackOpen),
        top: deps.input.top,
      },
      perf: {
        frameMs: r1(p.frameMs),
        gpuMs: r1(p.gpuMs),
        ...(p.totalGpuMs !== undefined ? { totalGpuMs: r1(p.totalGpuMs) } : {}),
        scale: r2(p.scale),
        graphics: s.graphics,
      },
      counts: {
        bodies: p.bodies,
        debris: cs?.debris ?? 0,
        loose: p.loose,
        fires: p.burning,
        smokeGrids: cs?.smokeGrids ?? 0,
        smokeCells: cs?.smokeCells ?? 0,
        cars: opts.getNearbyCarsCount(),
        blasts: opts.getBlasts(),
      },
      memory,
      events: crashEvents.slice(-CRASH_EVENTS_MAX),
    }
  }

  const writeBreadcrumb = (clean: boolean) => {
    if (breadcrumbTimer !== null) {
      clearTimeout(breadcrumbTimer)
      breadcrumbTimer = null
    }
    if (!crashStorage) return
    if (pageClosed && !clean && !deviceLostInfo) return
    if (!clean) heartbeatSeq++
    try {
      const crumb = buildBreadcrumb(clean)
      let raw = JSON.stringify(crumb)
      while (raw.length > CRASH_MAX_BYTES && crumb.events.length > 1) {
        crumb.events.shift()
        raw = JSON.stringify(crumb)
      }
      crashStorage.setItem(CRASH_STORAGE_KEY, raw)
      lastCrashBreadcrumb = crumb
      lastHeartbeatWriteMs = performance.now()
      crumbMemoryBytes = crumb.memory.totalWasm + (crumb.memory.gpu?.totalBytes ?? 0)
    } catch {
      /* storage unavailable, private mode, or quota exceeded */
    }
  }

  const scheduleBreadcrumb = () => {
    if (!crashStorage || pageClosed || pageHidden) return
    if (!deferBreadcrumb) {
      writeBreadcrumb(false)
      return
    }
    if (breadcrumbTimer !== null) return
    const epoch = lifeEpoch
    breadcrumbTimer = setTimeout(() => {
      breadcrumbTimer = null
      if (!attached || epoch !== lifeEpoch || !opts.isEnabled() || pageClosed || pageHidden) return
      writeBreadcrumb(false)
    }, 0)
  }

  const readPreviousBreadcrumb = (): { crumb: CrashBreadcrumb; ageMs: number } | null => {
    if (!crashStorage) return null
    try {
      const raw = crashStorage.getItem(CRASH_STORAGE_KEY)
      if (!raw || raw.length > 64_000) return null
      const parsed = JSON.parse(raw) as Partial<CrashBreadcrumb> | null
      if (!parsed || parsed.v !== 1 || typeof parsed.sessionId !== 'string' || parsed.sessionId === sessionId) return null
      if (parsed.clean !== false) return null
      if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null
      const ageMs = Date.now() - parsed.at
      if (ageMs < -60_000 || ageMs > CRASH_MAX_AGE_MS) return null
      return { crumb: parsed as CrashBreadcrumb, ageMs: Math.max(0, Math.round(ageMs)) }
    } catch {
      return null
    }
  }

  const pushCrashEvent = (kind: string, data?: Record<string, unknown>) => {
    if (!opts.isEnabled()) return
    const compact = compactCrashData(data)
    const t = opts.nowT()
    // Pipelines first set together share an entry, so that a burst does not push the rest out of the box (#1658).
    const last = kind === 'cold_draw' ? crashEvents[crashEvents.length - 1] : undefined
    const joined = last?.kind === 'cold_draw' && t - last.t < 100 && typeof last.data?.pipeline === 'string' && typeof compact?.pipeline === 'string'
      ? `${last.data.pipeline}, ${compact.pipeline}` : ''
    if (joined && joined.length <= 180) crashEvents[crashEvents.length - 1] = { t, kind, data: { pipeline: joined } }
    else crashEvents.push(compact ? { t, kind, data: compact } : { t, kind })
    if (crashEvents.length > CRASH_EVENTS_MAX) crashEvents.shift()
    if (!crashStorage || pageClosed || pageHidden) return
    if (IMMEDIATE_CRASH_EVENTS.has(kind)) {
      writeBreadcrumb(false)
    } else if (PROMPT_CRASH_EVENTS.has(kind) && performance.now() - lastHeartbeatWriteMs >= 250) {
      scheduleBreadcrumb()
    }
  }

  const onVisibilityChangeListener: EventListener = () => {
    const doc = docObjDefault()
    const hidden = Boolean(doc?.hidden)
    const state = doc?.visibilityState ?? (hidden ? 'hidden' : 'visible')
    const pNow = performance.now()
    opts.onVisibilityChange(hidden, pNow)
    if (hidden) {
      pageHidden = true
      if (hiddenAtEpochMs === null) hiddenAtEpochMs = Date.now()
      opts.pushEvent('visibility', { state })
      // Keep clean=false with hidden=true so background jetsam kills still report unclean_exit (#395).
      // Never overwrite a clean pagehide breadcrumb when visibilitychange fires after pagehide on reload/close.
      if (!pageClosed) writeBreadcrumb(false)
    } else {
      pageHidden = false
      hiddenAtEpochMs = null
      pageClosed = false
      opts.pushEvent('visibility', { state })
      writeBreadcrumb(false)
    }
  }

  const onPageHideListener: EventListener = () => {
    pageClosed = true
    cancelTimers()
    opts.onPageHideCancelDeferred()
    dropTabLock()
    writeBreadcrumb(true)
    const frames = opts.getFrames()
    if (opts.isEnabled() && deps.endpointBase !== null && frames - opts.getLastFlushedFrames() >= 30 && (frames > 60 || opts.getAnomalyCount() > 0)) {
      void opts.flushSession('pagehide', true)
    }
  }

  const onPageShowListener: EventListener = () => {
    if (pageClosed) {
      pageClosed = false
      pageHidden = Boolean(docObjDefault()?.hidden)
      if (opts.isEnabled() && !deviceLostInfo) acquireTabLock()
      if (!pageHidden) writeBreadcrumb(false)
    }
  }

  const onOnlineListener: EventListener = () => {
    void opts.flushFeedbackQueue()
  }

  return {
    name: 'recovery',
    get attached() { return attached },
    get hasStorage() { return crashStorage !== null },
    get heartbeatIntervalMs() { return heartbeatIntervalMs },
    get recoveredCrash() { return recoveredCrash },
    get crashBreadcrumb() { return lastCrashBreadcrumb },
    get heartbeats() { return heartbeatSeq },
    get pageClosed() { return pageClosed },
    get pageHidden() { return pageHidden },
    get deviceLostInfo() { return deviceLostInfo },
    get lastHeartbeatMs() { return lastHeartbeatMs },
    get lastMemoryWatchMs() { return lastMemoryWatchMs },
    get crumbMemoryBytes() { return crumbMemoryBytes },

    attach() {
      if (attached) return
      const winObj: EventTargetLike | null = opts.windowTarget !== undefined
        ? opts.windowTarget
        : (typeof window !== 'undefined' ? window : null)
      const docObj = docObjDefault()
      pageHidden = Boolean(docObj?.hidden)

      const installers: (() => () => void)[] = []
      if (docObj && typeof docObj.addEventListener === 'function') {
        installers.push(() => listenHook(docObj, 'visibilitychange', onVisibilityChangeListener))
      }
      if (winObj && typeof winObj.addEventListener === 'function') {
        installers.push(() => listenHook(winObj, 'pagehide', onPageHideListener))
        installers.push(() => listenHook(winObj, 'pageshow', onPageShowListener))
        if (opts.hasFeedbackQueue) {
          installers.push(() => listenHook(winObj, 'online', onOnlineListener))
        }
      }
      if (crashStorage) {
        installers.push(() => {
          if (opts.isEnabled() && !pageClosed && !deviceLostInfo) acquireTabLock()
          return () => dropTabLock()
        })
      }

      cleanup = installHooksAtomic(installers)
      lifeEpoch++
      attached = true

      if (winObj && opts.hasFeedbackQueue && typeof setTimeout === 'function' && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const epoch = lifeEpoch
        onlineFlushTimer = setTimeout(() => {
          onlineFlushTimer = null
          if (!attached || epoch !== lifeEpoch || pageClosed) return
          void opts.flushFeedbackQueue()
        }, 2500)
      }
    },

    dispose() {
      lifeEpoch++
      cancelTimers()
      if (!attached && !cleanup) {
        dropTabLock()
        return
      }
      const fn = cleanup
      cleanup = null
      attached = false
      fn?.()
      dropTabLock()
    },

    setEnabled(v) {
      if (!v) {
        cancelTimers()
        dropTabLock()
      } else if (attached && !pageClosed && !deviceLostInfo) {
        acquireTabLock()
      }
    },

    pushCrashEvent,
    writeBreadcrumb,
    scheduleBreadcrumb,
    cancelTimers,

    onHeartbeatDue(now) {
      lastHeartbeatMs = now
      scheduleBreadcrumb()
    },

    checkMemoryJump(now) {
      if (!crashStorage || !deps.crashState || pageClosed || pageHidden) return
      lastMemoryWatchMs = now
      const cs = deps.crashState()
      let bytes = cs.pageWasm + cs.moverWasm + (cs.pagedWasm ?? 0) + (cs.gpu?.totalBytes ?? 0)
      for (let i = 0; i < cs.makerWasm.length; i++) bytes += cs.makerWasm[i]
      if (bytes - crumbMemoryBytes >= CRASH_MEMORY_JUMP_BYTES) {
        lastHeartbeatMs = now
        writeBreadcrumb(false)
      }
    },

    onDeviceLost(info) {
      const reason = String(info?.reason || 'unknown').slice(0, 80)
      // (A page that is left gives its device back itself, `left-page.ts`: no loss, and the exit stays a clean one.)
      if (pageClosed && reason === 'destroyed') return
      const message = String(info?.message || '').slice(0, 300)
      deviceLostInfo = { reason, ...(message ? { message } : {}) }
      dropTabLock()
      if (!opts.isEnabled()) {
        writeBreadcrumb(false)
        return
      }
      opts.pushEvent('device_lost', { reason, ...(message ? { message } : {}) })
      opts.pushAnomaly(
        'gpu_fault',
        'critical',
        `WebGPU device lost (${reason})${message ? `: ${message.slice(0, 100)}` : ''}`,
        { deviceLost: true, reason, message },
        opts.playerCell(),
        `gpu_fault:device_lost:${reason}`,
        0,
      )
      writeBreadcrumb(false)
      if (deps.endpointBase !== null) void opts.flushSession('device_lost', true)
    },

    onDeviceRecovered(info) {
      const prevReason = deviceLostInfo?.reason
      deviceLostInfo = null
      if (attached && opts.isEnabled() && !pageClosed) acquireTabLock()
      if (!opts.isEnabled()) {
        if (!pageClosed && !pageHidden) writeBreadcrumb(false)
        return
      }
      const data: Record<string, unknown> = {}
      if (prevReason) data.previousReason = prevReason
      if (info?.reason) data.reason = String(info.reason).slice(0, 80)
      if (typeof info?.attempt === 'number' && Number.isFinite(info.attempt)) data.attempt = info.attempt
      opts.pushEvent('device_recovered', data)
      if (!pageClosed && !pageHidden) writeBreadcrumb(false)
    },

    runBootRecovery(nextAnomalyId) {
      if (!crashStorage) return
      const bootEpoch = lifeEpoch
      const applyCrashRecovery = (prior: { crumb: CrashBreadcrumb; ageMs: number }) => {
        const { crumb, ageMs } = prior
        recoveredCrash = crumb
        const gpuMb = crumb.memory?.gpu ? Math.round(crumb.memory.gpu.totalBytes / 1048576) : null
        const wasmMb = crumb.memory ? Math.round(crumb.memory.totalWasm / 1048576) : null
        const lastEv = crumb.events?.length ? crumb.events[crumb.events.length - 1]?.kind : null
        const backgroundKill = Boolean(crumb.hidden && !crumb.lost)
        const hiddenDurationS = crumb.hidden
          ? r1(Math.max(0, (Date.now() - (typeof crumb.hiddenAt === 'number' && Number.isFinite(crumb.hiddenAt) ? crumb.hiddenAt : crumb.at)) / 1000))
          : null
        const bits: string[] = []
        if (crumb.lost) bits.push(`device lost: ${crumb.lost.reason}`)
        if (crumb.hidden) bits.push(hiddenDurationS !== null ? `while hidden ${formatHiddenDuration(hiddenDurationS)}` : 'while hidden')
        if (crumb.street) bits.push(crumb.street)
        if (crumb.ui?.settings) bits.push('settings open')
        if (gpuMb !== null && gpuMb > 0) bits.push(`GPU ${gpuMb} MB`)
        if (wasmMb !== null && wasmMb > 0) bits.push(`WASM ${wasmMb} MB`)
        if (lastEv) bits.push(`last: ${lastEv}`)
        const summary = `Previous session (${crumb.sessionId}) ended unexpectedly after ${crumb.uptimeS}s in ${crumb.mode} mode${bits.length ? ` (${bits.join(', ')})` : ''}`
        const where = Array.isArray(crumb.cell) && crumb.cell.length === 3 ? cellToGeo(crumb.cell, deps, crumb.street || undefined) : undefined
        const anomaly: Anomaly = {
          id: nextAnomalyId(),
          t: 0,
          at: new Date().toISOString(),
          kind: 'unclean_exit',
          behindLoader: crumb.behindLoader === true,
          // Background tab evictions by iOS jetsam are expected OS behavior, not foreground crashes (#1733).
          severity: backgroundKill ? 'low' : 'critical',
          summary,
          ...(where ? { where } : {}),
          detail: {
            previousSessionId: crumb.sessionId,
            ageMs,
            ...(crumb.hidden ? { hidden: true, ...(hiddenDurationS !== null ? { hiddenDurationS } : {}) } : {}),
            ...(crumb.lost ? { lost: crumb.lost } : {}),
            breadcrumb: crumb,
          },
        }
        opts.onRecordRecoveredAnomaly(anomaly)
        opts.pushEvent('unclean_exit', {
          previousSessionId: crumb.sessionId,
          uptimeS: crumb.uptimeS,
          lastEvent: lastEv,
          ...(crumb.hidden ? { hidden: true, ...(hiddenDurationS !== null ? { hiddenDurationS } : {}) } : {}),
        })
      }

      const flushRecovery = () => {
        if (!recoveredCrash || !attached || bootEpoch !== lifeEpoch) return
        const crumb = recoveredCrash
        if (deps.endpointBase !== null) {
          void Promise.race([opts.releaseReady, new Promise<void>((r) => setTimeout(r, 400))])
            .then(() => {
              if (!attached || bootEpoch !== lifeEpoch) return false
              return opts.flushSession('unclean_exit', false)
            })
            .then(
              (reported) => { try { deps.onUncleanExit?.({ breadcrumb: crumb, reported }) } catch { /* ignore */ } },
              () => { try { deps.onUncleanExit?.({ breadcrumb: crumb, reported: false }) } catch { /* ignore */ } },
            )
        } else {
          queueMicrotask(() => {
            if (!attached || bootEpoch !== lifeEpoch) return
            try { deps.onUncleanExit?.({ breadcrumb: crumb, reported: false }) } catch { /* ignore */ }
          })
        }
      }

      const prior = readPreviousBreadcrumb()
      if (prior && tabLocks && typeof tabLocks.query === 'function') {
        const priorLock = `vw.tab.${prior.crumb.sessionId}`
        void tabLocks.query().then((state) => {
          if (!attached || bootEpoch !== lifeEpoch) return
          const stillAlive = Boolean(state?.held?.some((l) => l.name === priorLock))
          if (!stillAlive) applyCrashRecovery(prior)
          lastHeartbeatMs = performance.now()
          writeBreadcrumb(false)
          flushRecovery()
        }, () => {
          if (!attached || bootEpoch !== lifeEpoch) return
          applyCrashRecovery(prior)
          lastHeartbeatMs = performance.now()
          writeBreadcrumb(false)
          flushRecovery()
        })
      } else {
        if (prior) applyCrashRecovery(prior)
        lastHeartbeatMs = performance.now()
        writeBreadcrumb(false)
        flushRecovery()
      }
    },

    clear() {
      // Keep crashStorage / recoveredCrash / heartbeats across clear() (matching prior recorder.ts behavior).
    },
  }
}
