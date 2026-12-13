// Black-box gameplay flight recorder & passive anomaly detector (#64).
// Keeps a bounded in-memory ring buffer (~30 s of 5 Hz keyframes, ~300 discrete events, ~100 replayable edits,
// and deduplicated anomalies) with zero network traffic during play. Exposes a clean API on `engine.recorder`
// for human feedback (feedback.ts), local session flushes (POST /api/session), deterministic replay (replay.mjs),
// and GTA-style automated / AI playtest runners (playtest.mjs).
import type { GpuPassBreakdown } from './gpu-frame-cost.ts'
import type { LatePipelineCompileEvent } from './pipeline-registry.ts'
import type { Input } from './input.ts'
import type { Living } from './living.ts'
import type { Marcher, View } from './march.ts'
import type { Me } from './person.ts'
import type { Street } from './street-api.ts'
import { DEVICE, FRAME, TIER } from './bay.ts'
import {
  buildFeedbackFormData,
  createFeedbackQueue,
  encodeFeedbackUpload,
  selectPriorityAnomalies,
  type FeedbackQueue,
  type QueuedFeedbackRecord,
} from './feedback-queue.ts'

export type Severity = 'critical' | 'high' | 'medium' | 'low'

export type AnomalyKind =
  | 'runtime_error'
  | 'gpu_fault'
  | 'worker_lost'
  | 'nan_state'
  | 'player_stuck'
  | 'fell_under_ground'
  | 'inside_solid'
  | 'vehicle_overlap'
  | 'vehicle_stuck'
  | 'vehicle_in_solid'
  | 'vehicle_flipped'
  | 'vehicle_ground_glitch'
  | 'physics_explosion'
  | 'pool_exhausted'
  | 'tile_load_failure'
  | 'frame_stall'
  | 'low_frame_rate'
  | 'console_error'
  | 'hud_overlap'
  | 'hud_safe_area'
  | 'pedestrian_glitch'
  | 'input_lockup'
  | 'memory_pressure'
  | 'asleep_unsupported'
  | 'unclean_exit'
  | 'invisible_hit'
  | 'late_sector_in_frustum'

export interface HudRect {
  name: string
  left: number
  top: number
  right: number
  bottom: number
  reticle?: boolean
  modal?: boolean
}

export interface SafeInsets {
  top: number
  right: number
  bottom: number
  left: number
}

export interface PedestrianSnap {
  seed: number
  at: readonly [number, number, number]
  walking?: number
  running?: number
  pace?: number
  down?: number
  name?: string
  inCar?: boolean
}

export interface MemorySample {
  usedJSHeapSize: number
  totalJSHeapSize: number
  jsHeapSizeLimit: number
}

export interface GeoRef {
  cell: [number, number, number]
  latLon?: [number, number]
  tile?: string
  square?: string
  street?: string
}

export interface VehicleSnap {
  id: number
  kind: 'parked' | 'traffic' | 'cable' | 'tram' | 'living'
  model: string
  name: string
  x: number
  y: number
  z: number
  heading: number
  v: number
  long: number
  wide: number
  road: string
  lane: number
  s: number
  wait: string
  /** Set when traffic is legitimately queued behind an unbypassable stopped living/player obstruction. */
  waitReason?: 'obstruction-no-bypass'
  stuck: number
  blocked: boolean
  living: boolean
  /** Longitudinal hull crush allowance in 10 cm cells for damaged living cars (avoids false overlap alerts, #1141). */
  crushCells?: number
}

const VALID_TRAFFIC_WAITS = new Set(['lights', 'stop sign', 'bus stop', 'blast', 'person', 'queue'])
/** Normal stall threshold (seconds) vs extended ceiling for legitimately queued traffic behind an unbypassable living obstruction. */
export const VEHICLE_STUCK_THRESHOLD_S = 12
export const VEHICLE_OBSTRUCTION_QUEUE_CEILING_S = 45

/** Returns true when a traffic vehicle snapshot should trigger a `vehicle_stuck` anomaly. */
export function isVehicleStuckAnomaly(a: VehicleSnap): boolean {
  if (a.kind !== 'traffic' || a.blocked || VALID_TRAFFIC_WAITS.has(a.wait)) return false
  const threshold = a.waitReason === 'obstruction-no-bypass' ? VEHICLE_OBSTRUCTION_QUEUE_CEILING_S : VEHICLE_STUCK_THRESHOLD_S
  return a.stuck > threshold
}

export interface Keyframe {
  t: number
  dt: number
  clock: number
  mode: 'flying' | 'foot' | 'riding'
  inputTop: string
  pose: [number, number, number, number, number, number]
  input: {
    held: string[]
    stick: [number, number]
  }
  foot: {
    at: [number, number, number]
    yaw: number
    speed: number
    aloft: boolean
    canopy: boolean
  } | null
  ride: {
    id: number
    name: string
    ref?: string
    at: [number, number, number]
    rot: [number, number, number, number]
    front: [number, number, number]
    kmh: number
    gear: number
    rpm: number
    slip: number
    drifting: boolean
    surface: string
    dents: number
  } | null
  perf: {
    frameMs: number
    gpuMs: number
    totalGpuMs?: number
    cpuMs: number
    workCpuMs?: number
    presentWaitMs?: number
    scale: number
    wanted: number
    stale: number
    poolPct: number
    poolFull: number
    bodies: number
    loose: number
    burning: number
  }
  cars: VehicleSnap[]
  streetRng: number | null
}

export interface TraceEvent {
  t: number
  kind: string
  data?: Record<string, unknown>
}

export interface ReplayEdit {
  t: number
  op: 'strike' | 'ignite' | 'shoot' | 'cut' | 'place' | 'set' | 'reset'
  at?: [number, number, number]
  radius?: number
  spark?: boolean
  kind?: number
  from?: [number, number, number]
  speed?: [number, number, number]
}

export interface Anomaly {
  id: string
  t: number
  at: string
  kind: AnomalyKind
  severity: Severity
  summary: string
  where?: GeoRef
  detail: Record<string, unknown>
  /** Optional captured ring context around the anomaly (populated by soak/session archival). */
  context?: {
    keyframes?: Keyframe[]
    events?: TraceEvent[]
  }
  /** Optional relative image filename saved beside the session JSON in the inbox. */
  screenshotFile?: string
}

export interface PickInfo {
  distanceM: number
  cell: [number, number, number]
  material: number
  colour: number
  geo?: GeoRef
  nearVehicle?: { id: number; kind: string; name: string; distanceM: number }
}

export interface SessionSummary {
  sessionId: string
  durationS: number
  frames: number
  fpsP50: number
  fpsP95: number
  worstGapMs: number
  stalls: number
  distanceM: number
  blasts: number
  crashes: number
  nearMisses: number
  vehiclesDriven: number
  anomalyCount: number
  anomaliesByKind: Record<string, number>
  criticalCount: number
  highCount: number
  /** Counts of world edits that cannot be reconstructed by `replayEdit` (`lay`, `carveCells`, `echo`, #393). */
  unreplayableEdits?: Record<string, number>
  /** Number of non-studio GPU pipelines compiled after `loaderDismissed` (#1610). */
  latePipelineCompiles?: number
  /** Collisions with un-uploaded poles/sectors (#1613). */
  invisibleHit: number
  /** Near-frustum L0 columns encountered un-uploaded after `seen.near` (#1613). */
  lateSectorInFrustum: number
}

export interface CrashEvent {
  t: number
  kind: string
  data?: Record<string, unknown>
}

export interface CrashMemory {
  /** Page core `WebAssembly.Memory.buffer.byteLength`. */
  pageWasm: number
  /** Mover physics worker `WebAssembly.Memory.buffer.byteLength`. */
  moverWasm: number
  /** Sector maker workers' `WebAssembly.Memory.buffer.byteLength`. */
  makerWasm: number[]
  /** Sum of reported WASM linear memory bytes across page and workers. */
  totalWasm: number
  /** Chromium `performance.memory` snapshot where available. */
  jsHeap?: { used: number; total: number; limit: number }
  /** Live & peak GPU allocation ledger snapshot (bytes & counts). */
  gpu?: {
    bufBytes: number
    texBytes: number
    totalBytes: number
    bufs: number
    texs: number
    peakBytes: number
  }
}

export interface CrashBreadcrumb {
  v: 1
  sessionId: string
  release: string | null
  startedAt: number
  at: number
  uptimeS: number
  seq: number
  clean: boolean
  /** True when the tab was hidden (`visibilitychange`); clean stays false so background jetsam reports `unclean_exit` (#395). */
  hidden?: boolean
  /** Populated when the WebGPU device was lost in this session so Reload never marks the breadcrumb clean (#392). */
  lost?: { reason: string; message?: string }
  mode: 'flying' | 'foot' | 'riding'
  pos: [number, number, number]
  cell: [number, number, number]
  street: string
  ui: {
    settings: boolean
    map: boolean
    feedback: boolean
    top: string
  }
  perf: {
    frameMs: number
    gpuMs: number
    totalGpuMs?: number
    scale: number
    graphics: string
  }
  counts: {
    bodies: number
    debris: number
    loose: number
    fires: number
    smokeGrids: number
    smokeCells: number
    cars: number
    blasts: number
  }
  memory: CrashMemory
  events: CrashEvent[]
}

/** The adapter a report came from: `GPUAdapterInfo`'s strings, as `describe` (probe/tell.ts) put them in `env.gpu`. */
export interface ReportGpu {
  vendor?: string
  architecture?: string
  device?: string
  description?: string
}

/** The dynamic resolution governor's state (res-governor.ts, `engine.governor`): what it is doing, how far it has gone. */
export interface GovernorFacts {
  role: string
  scale: number
  floor: number
  shed: number
}

/** `engine.graphics.resolution` trimmed to how the resolution was chosen (graphics-settings.ts). */
export interface ResolutionFacts {
  setup: string
  auto: boolean
  autoDetected: boolean
  detected: string
  fixed: boolean
}

export interface SessionTrace {
  version: 1
  kind: 'session' | 'feedback'
  sessionId: string
  startedAt: string
  capturedAt: string
  reason: string
  /** Optional session tags (e.g. `fault-injection` for intentional fault-testing runs). */
  tags?: string[]
  meta: {
    url: string
    pathname: string
    search: string
    build: string
    release: string | null
    frame: string | null
    bay: boolean
    localRealm: string | null
    viewport: [number, number]
    dpr: number
    env: Record<string, unknown>
    settings: {
      hour: number | null
      rain: number
      fog: number
      graphics: string
      scale: number
      fov: number
      hud: string | null
    }
    /** Exact rendered camera eye (metres) and look angles (radians) at snapshot time, including third-person / driving cam offset. */
    camera?: [number, number, number, number, number, number]
    /** The WebGPU adapter as `env.gpu` described it (no limits, no features), when it is known. */
    gpu?: ReportGpu
    /** The dynamic resolution governor at snapshot time (res-governor.ts), when it runs. */
    governor?: GovernorFacts | null
    /** Frames a second the page aims at: the pacing rate, or 60 when drawing every refresh or not known. */
    targetFps?: number
    /** The resolution setup tools read at `engine.graphics.resolution`, trimmed to what says how it was chosen. */
    resolution?: ResolutionFacts | null
    /** Per-pass GPU timestamp breakdown at snapshot time (`engine.gpuPassMs`, #1596). */
    gpuPassMs?: GpuPassBreakdown | null
    /** Pipelines compiled after `loaderDismissed` outside `'studio'`/`'idle'` (`engine.pipelines.lateCompiles`, #1610). */
    latePipelineCompiles?: readonly LatePipelineCompileEvent[]
    /** Uncapped total count of late pipeline compiles (may exceed the bounded `latePipelineCompiles` event window, #1610). */
    latePipelineCompileCount?: number
    /** Optional metadata attached by automated soak runners (seed, route, GPU quietness, etc.). */
    soak?: Record<string, unknown>
  }
  summary: SessionSummary
  pick?: PickInfo | null
  voxelAround?: {
    origin: [number, number, number]
    solid: number
    below: number
    above: number
    ahead: number
  } | null
  keyframes: Keyframe[]
  events: TraceEvent[]
  edits: ReplayEdit[]
  anomalies: Anomaly[]
  /** Breadcrumb recovered from a prior session that ended without a clean exit (#255). */
  previousCrash?: CrashBreadcrumb | null
  diagnostics?: {
    tiles?: { fetched: number; failed: number; retried: number; timedOut: number; shared: number; water: number; held: number; bytes: number; lastError?: string }
    mover?: { ticking: boolean; waitMs: number; bodies: number; waiting: number; wasmBytes?: number }
    workers?: { busy: number[]; maxAskMs: number; crashed: number; lacking: number; lateSectorInFrustum?: number; invisibleHit?: number; wasmBytes?: number[]; lastFailure?: WorkerFailureInfo | null }
    gpu?: { bufferBytes: number; textureBytes: number; totalBytes: number; buffers: number; textures: number; peakBufferBytes: number; peakTextureBytes: number; peakBytes: number }
    fineCore?: { mode: 'wasm' | 'ts'; error: string | null }
    spent?: Record<string, number>
    notes?: string[]
  }
}

export interface FeedbackPayload extends SessionTrace {
  kind: 'feedback'
  feedback: {
    message: string
    category?: string
    pin?: [number, number] | null
  }
  screenshot?: string | null
}

/** Gameplay keys polled for black-box replay. Only keys already owned/yielded in keys.ts or non-letter controls. */
const TRACKED_KEYS = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyC', 'KeyE', 'KeyF', 'KeyG', 'KeyH', 'KeyB', 'KeyV', 'KeyR', 'KeyQ', 'KeyX',
  'Space', 'ShiftLeft', 'ShiftRight', 'ControlLeft',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
] as const

const MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'] as const

/** Solid architectural materials from engine/core/src/kinds.rs (BRICK=8, PLASTER=9, WOOD=10, GLASS=11, STEEL=12, ROOFING=14, LAMP=15; excludes terrain EARTH=1..SAND=4, WATER=5, ASPHALT=6, CONCRETE=7, LEAVES=13). */
const BUILDING_MATERIALS = new Set([8, 9, 10, 11, 12, 14, 15])
const MAT_WATER = 5
const MAT_LEAVES = 13
/** Non-air, non-water, non-foliage voxel check (`kinds.rs`: WATER=5, LEAVES=13, #395). */
const isSolidMat = (m: number): boolean => m !== 0 && m !== MAT_WATER && m !== MAT_LEAVES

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
    for (const k of ['message', 'reason', 'which', 'cause', 'previousSessionId', 'lost', 'hidden', 'subtype', 'deviceLost']) {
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
      meta: { url: trace.meta.url, build: trace.meta.build, release: trace.meta.release, bay: trace.meta.bay, localRealm: trace.meta.localRealm, viewport: trace.meta.viewport, dpr: trace.meta.dpr, env: {}, settings: trace.meta.settings, gpu: trace.meta.gpu, governor: trace.meta.governor, targetFps: trace.meta.targetFps, resolution: trace.meta.resolution },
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
  // Last-resort minimal envelope if anomaly list itself still overflows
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
  // An envelope over the cap is refused whole, so the earlier crash goes before the rest does.
  if (bytes > maxBytes && minimal.previousCrash) {
    body = JSON.stringify({ ...minimal, previousCrash: undefined })
    bytes = utf8Bytes(body)
  }
  return { body, bytes, trimmed: true }
}

const r1 = (n: number) => Math.round(n * 10) / 10
const r2 = (n: number) => Math.round(n * 100) / 100
const r3 = (n: number) => Math.round(n * 1000) / 1000

/** True only when a ridden vehicle jumps faster than 720 km/h (`2000 cells/s`) and > 20 m in < 0.25 s (#393). */
export function isExplosionJump(jumpCells: number, fastDt: number): boolean {
  return fastDt > 0 && fastDt < 0.25 && jumpCells > 200 && (jumpCells / fastDt) > 2000
}

/** Controllable vehicle schemes from living.ts `SCHEMES` (excludes handheld weapons/props). */
export const VEHICLE_CONTROLS: ReadonlySet<string> = new Set(['drive', 'ride', 'fly', 'hover'])

/** True only for living things that are actual controllable vehicles, never handheld props/weapons. */
export function isLivingVehicle(t: { alive?: boolean; controls?: unknown } | null | undefined): boolean {
  return Boolean(t?.alive && typeof t.controls === 'string' && VEHICLE_CONTROLS.has(t.controls))
}

/**
 * Effective HUD viewport size for safe-area and clip auditing.
 * In standalone iOS PWAs (`pwa.ts` `fitStandaloneHeight`), `--app-h` extends `#over` to the full physical
 * screen height while `window.innerHeight` remains one status bar shorter; use `--app-h` when it falls
 * within the standalone status-bar delta so bottom-anchored HUD controls aren't falsely flagged.
 */
export function effectiveHudViewport(
  innerW: number,
  innerH: number,
  appH?: string | number | null,
): [number, number] {
  const parsed = typeof appH === 'number' ? appH : typeof appH === 'string' ? parseFloat(appH) : NaN
  const h = Number.isFinite(parsed) && parsed > innerH + 1 && parsed < innerH + 140 ? parsed : innerH
  return [innerW, h]
}

/** Pure HUD layout audit: returns overlapping control pairs and viewport/safe-area violations. */
export function auditHudLayout(
  items: readonly HudRect[],
  viewport: readonly [number, number],
  safe: SafeInsets = { top: 0, right: 0, bottom: 0, left: 0 },
): {
  overlaps: { a: string; b: string; overlapPx: number; reticle: boolean; rectA: [number, number, number, number]; rectB: [number, number, number, number] }[]
  safeViolations: { element: string; edges: string[]; clippedOutside: boolean; rect: [number, number, number, number] }[]
} {
  const [vw, vh] = viewport
  const overlaps: { a: string; b: string; overlapPx: number; reticle: boolean; rectA: [number, number, number, number]; rectB: [number, number, number, number] }[] = []
  const safeViolations: { element: string; edges: string[]; clippedOutside: boolean; rect: [number, number, number, number] }[] = []
  const anyModal = items.some((it) => it.modal)

  for (let i = 0; i < items.length; i++) {
    const a = items[i]
    const w = a.right - a.left
    const h = a.bottom - a.top
    if (w < 1 || h < 1) continue

    // Safe area & viewport clip check (skip tiny center reticle)
    if (!a.reticle) {
      const edges: string[] = []
      let clippedOutside = false
      if (a.left < -1.5) { edges.push('clip-left'); clippedOutside = true }
      else if (safe.left > 0 && a.left < safe.left - 1.5) edges.push('safe-left')
      if (a.top < -1.5) { edges.push('clip-top'); clippedOutside = true }
      else if (safe.top > 0 && a.top < safe.top - 1.5) edges.push('safe-top')
      if (a.right > vw + 1.5) { edges.push('clip-right'); clippedOutside = true }
      else if (safe.right > 0 && a.right > vw - safe.right + 1.5) edges.push('safe-right')
      if (a.bottom > vh + 1.5) { edges.push('clip-bottom'); clippedOutside = true }
      else if (safe.bottom > 0 && a.bottom > vh - safe.bottom + 1.5) edges.push('safe-bottom')
      if (edges.length) {
        safeViolations.push({
          element: a.name,
          edges,
          clippedOutside,
          rect: [Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)],
        })
      }
    }

    // Pairwise overlap check
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j]
      if (a.modal !== b.modal) continue
      if (anyModal && (a.reticle || b.reticle)) continue
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left)
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
      if (ox <= 0 || oy <= 0) continue
      const touchesReticle = Boolean(a.reticle || b.reticle)
      const area = ox * oy
      // Require meaningful overlap (>= 4 px on both axes & > 16 px^2) except for the 5x5 reticle dot
      if (touchesReticle ? (ox >= 1 && oy >= 1) : (ox >= 4 && oy >= 4 && area > 16)) {
        overlaps.push({
          a: a.name,
          b: b.name,
          overlapPx: Math.round(area),
          reticle: touchesReticle,
          rectA: [Math.round(a.left), Math.round(a.top), Math.round(a.right), Math.round(a.bottom)],
          rectB: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)],
        })
      }
    }
  }
  return { overlaps, safeViolations }
}

export interface PedTrackEntry {
  x: number
  y: number
  z: number
  t: number
  stuckS: number
}

export interface PedGlitchFinding {
  subtype: 'nan' | 'sunk' | 'teleport' | 'stuck' | 'overlap'
  severity: Severity
  summary: string
  at: [number, number, number]
  detail: Record<string, unknown>
  cooldownKey: string
}

/** Pure pedestrian anomaly detector: NaN, subsurface-sunk, teleporting, stuck, or persistently overlapping pedestrians. */
export function detectPedestrianGlitches(
  peds: readonly PedestrianSnap[],
  prevMap: Map<number, PedTrackEntry>,
  overlapMap: Map<string, number>,
  nowMs: number,
  groundAt: (x: number, z: number) => number,
  topAt: (x: number, z: number) => number,
  center?: readonly [number, number, number],
  maxRadius = 600,
  excludeSeed?: number,
): PedGlitchFinding[] {
  const findings: PedGlitchFinding[] = []
  const seenSeeds = new Set<number>()
  const activePairs = new Set<string>()
  const nearby: PedestrianSnap[] = []

  for (let i = 0; i < peds.length && nearby.length < 120; i++) {
    const p = peds[i]
    if (!p || !Array.isArray(p.at) || p.at.length < 3) continue
    if (excludeSeed !== undefined && p.seed === excludeSeed) continue
    if (p.inCar) continue
    const [x, y, z] = p.at
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      findings.push({
        subtype: 'nan',
        severity: 'high',
        summary: `Pedestrian #${p.seed} has non-finite coordinates`,
        at: [0, 0, 0],
        detail: { subtype: 'nan', seed: p.seed, name: p.name ?? null, at: [x, y, z] },
        cooldownKey: `ped_glitch:nan:${p.seed}`,
      })
      continue
    }
    if (center && Math.hypot(x - center[0], z - center[2]) > maxRadius) continue
    if (seenSeeds.has(p.seed)) continue
    seenSeeds.add(p.seed)
    nearby.push(p)

    // 1. Subsurface-sunk check (ignore unloaded BED = -30 terrain squares; keep deep y < -200 check unconditional)
    const gx = Math.round(x), gz = Math.round(z)
    const ground = groundAt(gx, gz)
    const topMat = topAt(gx, gz) & 15
    if (y < -200 || (Number.isFinite(ground) && ground > -25 && topMat !== MAT_WATER && topMat !== MAT_LEAVES && y < ground - 6)) {
      findings.push({
        subtype: 'sunk',
        severity: 'medium',
        summary: `Pedestrian #${p.seed} sunk ${((ground - y) / 10).toFixed(1)} m below ground`,
        at: [x, y, z],
        detail: { subtype: 'sunk', seed: p.seed, name: p.name ?? null, y: r1(y), ground: r1(ground), deltaCells: r1(y - ground) },
        cooldownKey: `ped_glitch:sunk:${p.seed}`,
      })
    }

    // 2. Teleport & stuck checks against prior observation
    const prev = prevMap.get(p.seed)
    if (prev) {
      const dtS = (nowMs - prev.t) / 1000
      if (dtS >= 0.2 && dtS <= 3.0) {
        const horiz = Math.hypot(x - prev.x, z - prev.z)
        const speedCells = horiz / dtS
        if (speedCells > 140) {
          findings.push({
            subtype: 'teleport',
            severity: 'medium',
            summary: `Pedestrian #${p.seed} teleported ${(horiz / 10).toFixed(1)} m in ${dtS.toFixed(2)} s`,
            at: [x, y, z],
            detail: { subtype: 'teleport', seed: p.seed, name: p.name ?? null, jumpCells: r1(horiz), dtS: r2(dtS), from: [r1(prev.x), r1(prev.y), r1(prev.z)], to: [r1(x), r1(y), r1(z)] },
            cooldownKey: `ped_glitch:teleport:${p.seed}`,
          })
          prev.stuckS = 0
        } else if ((p.walking ?? 0) > 0.5 && !(p.down && p.down > 0.3)) {
          if (horiz < 0.5) {
            prev.stuckS += dtS
            if (prev.stuckS >= 4.0) {
              findings.push({
                subtype: 'stuck',
                severity: 'low',
                summary: `Pedestrian #${p.seed} walking in place for ${prev.stuckS.toFixed(1)} s`,
                at: [x, y, z],
                detail: { subtype: 'stuck', seed: p.seed, name: p.name ?? null, seconds: r1(prev.stuckS), movedCells: r2(horiz), walking: r2(p.walking ?? 0), pace: r1(p.pace ?? 0) },
                cooldownKey: `ped_glitch:stuck:${p.seed}`,
              })
              prev.stuckS = 0
            }
          } else {
            prev.stuckS = 0
          }
        } else {
          prev.stuckS = 0
        }
      } else {
        prev.stuckS = 0
      }
      prev.x = x; prev.y = y; prev.z = z; prev.t = nowMs
    } else {
      prevMap.set(p.seed, { x, y, z, t: nowMs, stuckS: 0 })
    }
  }

  // Prune stale tracked seeds
  if (prevMap.size > 240) {
    for (const [seed, entry] of prevMap) {
      if (nowMs - entry.t > 10_000) prevMap.delete(seed)
    }
  }

  // 3. Pairwise pedestrian overlap check (require >= 2 consecutive samples so passing pedestrians never false-positive)
  for (let i = 0; i < nearby.length; i++) {
    const a = nearby[i]
    for (let j = i + 1; j < nearby.length; j++) {
      const b = nearby[j]
      const dx = a.at[0] - b.at[0], dz = a.at[2] - b.at[2], dy = Math.abs(a.at[1] - b.at[1])
      if (dy > 12 || Math.abs(dx) > 3 || Math.abs(dz) > 3) continue
      const d = Math.hypot(dx, dz)
      if (d < 2.2) {
        const pairKey = a.seed < b.seed ? `${a.seed}:${b.seed}` : `${b.seed}:${a.seed}`
        activePairs.add(pairKey)
        const streak = (overlapMap.get(pairKey) ?? 0) + 1
        overlapMap.set(pairKey, streak)
        if (streak >= 2) {
          const mid: [number, number, number] = [(a.at[0] + b.at[0]) * 0.5, (a.at[1] + b.at[1]) * 0.5, (a.at[2] + b.at[2]) * 0.5]
          findings.push({
            subtype: 'overlap',
            severity: 'medium',
            summary: `Pedestrians #${a.seed} & #${b.seed} overlapping (${(d / 10).toFixed(2)} m apart)`,
            at: mid,
            detail: { subtype: 'overlap', aSeed: a.seed, bSeed: b.seed, distCells: r2(d), streak },
            cooldownKey: `ped_glitch:overlap:${pairKey}`,
          })
        }
      }
    }
  }
  for (const k of overlapMap.keys()) if (!activePairs.has(k)) overlapMap.delete(k)

  return findings
}

/** Shared singleton console.error interceptor so multiple createRecorder() calls never stack wrappers. */
const consoleErrorListeners = new Set<(message: string, isWebGpu: boolean, stack?: string) => void>()
let consoleErrorHooked = false
let inConsoleError = false

/** Formats a `console.error` argument into text, preserving Error stack frames (#392). */
export function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  if (arg instanceof Error) {
    const head = arg.message || arg.name
    if (arg.stack) {
      const stack = arg.stack.trim()
      return stack.includes(head) ? stack : `${head}\n${stack}`
    }
    return head
  }
  if (arg === null || arg === undefined) return String(arg)
  if (typeof arg === 'object') {
    try { return JSON.stringify(arg).slice(0, 200) } catch { return String(arg) }
  }
  return String(arg)
}

function ensureConsoleErrorHook(): void {
  if (consoleErrorHooked || typeof console === 'undefined' || typeof console.error !== 'function') return
  consoleErrorHooked = true
  const orig = console.error.bind(console)
  console.error = (...args: unknown[]) => {
    orig(...args)
    if (inConsoleError || consoleErrorListeners.size === 0) return
    inConsoleError = true
    try {
      let stack: string | undefined
      for (const a of args) {
        if (a instanceof Error && a.stack) { stack = a.stack.slice(0, 2400); break }
      }
      const msg = args.map(formatConsoleArg).join(' ').slice(0, 500)
      if (msg) {
        const isWebGpu = /webgpu|gpuvalidation|wgsl|device was lost|gpubuffer|gputexture|gpudevice/i.test(msg)
        for (const fn of consoleErrorListeners) {
          try { fn(msg, isWebGpu, stack) } catch { /* never break caller */ }
        }
      }
    } finally {
      inConsoleError = false
    }
  }
}

/** Exact 2D Separating Axis Theorem penetration depth between two oriented rectangles (in cells). Positive means overlapping. */
export function obbPenetration(
  ax: number, az: number, aHeading: number, aHalfL: number, aHalfW: number,
  bx: number, bz: number, bHeading: number, bHalfL: number, bHalfW: number,
): number {
  const afx = Math.cos(aHeading), afz = Math.sin(aHeading), arx = -afz, arz = afx
  const bfx = Math.cos(bHeading), bfz = Math.sin(bHeading), brx = -bfz, brz = bfx
  const dx = bx - ax, dz = bz - az
  let maxGap = -Infinity
  const axes: [number, number][] = [[afx, afz], [arx, arz], [bfx, bfz], [brx, brz]]
  for (const [ux, uz] of axes) {
    const d = Math.abs(dx * ux + dz * uz)
    const pA = aHalfL * Math.abs(afx * ux + afz * uz) + aHalfW * Math.abs(arx * ux + arz * uz)
    const pB = bHalfL * Math.abs(bfx * ux + bfz * uz) + bHalfW * Math.abs(brx * ux + brz * uz)
    const g = d - (pA + pB)
    if (g > maxGap) maxGap = g
  }
  return -maxGap
}

function cellToGeo(cell: readonly [number, number, number], deps: RecorderDeps, street?: string): GeoRef {
  const c: [number, number, number] = [Math.round(cell[0]), Math.round(cell[1]), Math.round(cell[2])]
  const out: GeoRef = { cell: c }
  if (deps.bay && deps.projectCell) Object.assign(out, deps.projectCell(c[0], c[2]))
  if (street) out.street = street
  return out
}

/** Structured worker failure detail passed through `mended()` into `worker_lost` anomalies (#392). */
export interface WorkerFailureInfo {
  cause: string
  message: string
  stack?: string
  level?: number
  sx?: number
  sz?: number
}

export interface RecorderDeps {
  projectCell?(x: number, z: number): Partial<GeoRef>
  build: string
  localRealm: string | null
  bay: boolean
  env: () => Record<string, unknown>
  release: () => Promise<string | null>
  gpuFaults: () => readonly string[]
  input: Input
  pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  fov: () => number
  view: () => View
  /** Only what the last frame drew: the recorder never draws (a draw can compile a pipeline, #707). */
  march: Pick<Marcher, 'pickDrawn'>
  me: Me
  alive: Living
  street: () => Street | null
  worldStats: () => { wanted: number; stale: number; ready: number; poolUsed: number; poolWords: number; full: number; crashed: number }
  mended: () => {
    movers: number
    makers: number
    shadows?: number
    smoothers?: number
    makerFailure?: WorkerFailureInfo | null
    moverFailure?: WorkerFailureInfo | null
    shadowReason?: string
    smootherReason?: string
  }
  tileFails: () => number
  /** Optional last tile fetch/ingest failure reason for `tile_load_failure` detail (#392). */
  tileLastError?: () => string
  /** `targetFps`: frames a second the pacer aims at (absent or 0: every refresh, judged against 60). */
  perf: () => { frameMs: number; gpuMs: number; totalGpuMs?: number; cpuMs: number; targetFps?: number; rawCpuMs?: number; laps?: Readonly<Record<string, number>>; workCpuMs?: number; presentWaitMs?: number; scale: number; bodies: number; loose: number; burning: number; resting: boolean; paused: boolean; mapOpen: boolean; firstStill: boolean; /** Bodies asleep with nothing under them, as the mover's core last counted them (#370). */ asleepUnsupported?: { count: number; id: number; at: readonly [number, number, number]; unjudged?: number } | null }
  settings: () => { hour: number | null; rain: number; fog: number; graphics: string; hud: string | null }
  /** The dynamic resolution governor's state (res-governor.ts), read when `low_frame_rate` fires and in reports. */
  governor?: () => GovernorFacts | null
  /** `engine.graphics.resolution` (graphics-settings.ts), read only for reports; trimmed to `ResolutionFacts`. */
  resolution?: () => ResolutionFacts | null
  /** Per-pass GPU timing breakdown (`engine.gpuPassMs`, #1596), read lazily for snapshots and feedback reports. */
  gpuPassMs?: () => GpuPassBreakdown | null
  /** Non-studio/non-idle pipelines compiled after `loaderDismissed` (`pipeline-registry.ts`, #1610). */
  latePipelineCompiles?: () => readonly LatePipelineCompileEvent[]
  /** Uncapped total count of late pipeline compiles (`pipeline-registry.ts`, #1610). */
  latePipelineCompileCount?: () => number
  clock: () => number
  groundAt: (x: number, z: number) => number
  tunnelY?: (x: number, z: number) => number
  topAt: (x: number, z: number) => number
  worldKind: (x: number, y: number, z: number) => number
  whereLabel: () => string
  diagnostics?: () => NonNullable<SessionTrace['diagnostics']>
  /** Optional pedestrian snapshot hook (defaults to passive observation of `engine.folk.from`). */
  pedestrians?: () => readonly PedestrianSnap[]
  /** Optional memory reader hook (defaults to Chromium `performance.memory`). */
  memory?: () => MemorySample | null
  /** Optional HUD layout reader hook (defaults to throttled DOM query of visible HUD elements). */
  hudLayout?: () => { items: HudRect[]; viewport: [number, number]; safe: SafeInsets } | null
  /** Live UI, counts, WASM memory and GPU ledger hook for the crash black-box heartbeat (#255). */
  crashState?: () => {
    settingsOpen: boolean
    feedbackOpen: boolean
    debris: number
    smokeGrids: number
    smokeCells: number
    pageWasm: number
    moverWasm: number
    makerWasm: number[]
    gpu?: {
      bufferBytes: number
      textureBytes: number
      totalBytes: number
      buffers: number
      textures: number
      peakBytes: number
    } | null
  }
  /** Optional callback invoked when the previous session ended uncleanly (for a warm player notice). */
  onUncleanExit?: (info: { breadcrumb: CrashBreadcrumb; reported: boolean }) => void
  /** Override crash-box storage (defaults to `localStorage` when `crashState` or `crashBlackbox` is set; `null` disables). */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  /** Explicitly enable or disable localStorage crash black-box persistence (auto-enabled when `crashState` or `storage` is provided). */
  crashBlackbox?: boolean
  /** Override crash heartbeat cadence in ms (defaults to 2000 ms). */
  heartbeatMs?: number
  /** Defer non-critical breadcrumb writes and DOM HUD layout reads off rAF via `setTimeout(..., 0)` (defaults to true when using real `localStorage`, false for injected test storage). */
  deferPeriodic?: boolean
  /** Combined WASM + GPU memory budget in bytes for Safari/iPhone `memory_pressure` checks when `performance.memory` is absent (#395). */
  memoryBudgetBytes?: number
  /** Optional Web Locks adapter for live-tab detection (defaults to `navigator.locks` when available; `null` disables, #395). */
  locks?: {
    query(): Promise<{ held?: readonly { name?: string }[] }>
    request?(name: string, callback: () => Promise<void>): Promise<void>
  } | null
  endpointBase: string | null
  /** Optional dedicated endpoint for human feedback (`POST /api/feedback`), independent of session telemetry `endpointBase`. */
  feedbackEndpoint?: string | null
  /** Optional offline IndexedDB feedback queue adapter (defaults to `vw-feedback-queue-v1`; `null` disables queueing). */
  feedbackQueue?: FeedbackQueue | null
}

export interface Recorder {
  readonly sessionId: string
  /** Base URL for telemetry endpoints (`''` for same-origin, `null` when disabled/offline). */
  readonly endpointBase: string | null
  /** Endpoint for user feedback submissions (`'/api/feedback'`, or `null` when disabled). */
  readonly feedbackEndpoint: string | null
  readonly anomalies: readonly Anomaly[]
  readonly events: readonly TraceEvent[]
  readonly keyframes: readonly Keyframe[]
  readonly edits: readonly ReplayEdit[]
  /** Session-level tags persisted on snapshots and flushes (e.g. `fault-injection`). */
  readonly tags: readonly string[]
  /** Breadcrumb recovered from a prior session that ended without a clean exit (#255), or null. */
  readonly recoveredCrash: CrashBreadcrumb | null
  /** Most recently persisted heartbeat breadcrumb for this session, or null. */
  readonly crashBreadcrumb: CrashBreadcrumb | null
  /** Number of heartbeat breadcrumbs written to storage during this session. */
  readonly heartbeats: number
  enabled: boolean
  /** Adds a session-level tag (such as `fault-injection`) carried into snapshots and inbox flushes. */
  tag(name: string): void
  /** Called once per animation frame in main.ts. */
  frame(dt: number, gapMs: number, now: number, rawPerf?: { readonly rawCpuMs?: number; readonly laps?: Readonly<Record<string, number>> }): void
  /** Called immediately after `device.queue.submit()` inside main.ts's frame loop so canvas captures are never blank. */
  onPresented(canvas: HTMLCanvasElement): void
  /** Records a discrete gameplay/system event into the rolling log. */
  event(kind: string, data?: Record<string, unknown>): void
  /** Records a caught runtime/frame error with its stack into the trace as a critical `runtime_error` anomaly (#392). */
  error(err: unknown, source?: string): void
  /** Records WebGPU device loss as a critical `gpu_fault` anomaly, persists `lost` on the breadcrumb, and flushes (#392). */
  deviceLost(info: { reason: string; message?: string }): void
  /** Records a replayable world edit/action (blast, cut, ignite, shoot, place, set, reset). */
  edit(edit: Omit<ReplayEdit, 't'>): void
  /** Counts a world edit that `replayEdit` cannot reconstruct (`lay`, `carveCells`, `echo`, #393). */
  noteUnreplayableEdit(kind: string): void
  /** Records a structured checkpoint/annotation (used by automated & AI playtesters). */
  mark(name: string, data?: Record<string, unknown>): void
  /** Records a collision against an un-uploaded pole or L0 sector (`invisibleHit`, #1613). */
  recordInvisibleHit(at: readonly [number, number, number], detail: { kind: 'pole' | 'sector'; speed?: number; tile?: string }): void
  /** Records near-frustum L0 columns encountered un-uploaded after `seen.near` (`lateSectorInFrustum`, #1613). */
  recordLateSectorInFrustum(count: number, at: readonly [number, number, number]): void
  /** Resets jump/teleport baselines (for physics_explosion) on deliberate moves (place, summon, mount, teleport, district jump). */
  noteTeleport(info?: { thingId?: number; target?: readonly [number, number, number] | null; reason?: string }): void
  /**
   * Begins a harness-declared stall-suppression window (e.g. screenshot capture). Players never call this.
   * Returns a numeric token for `endHold(id)`; auto-expires after `maxMs` (default 15 s) so an aborted
   * script can never permanently mute stall detection.
   */
  beginHold(reason?: string, maxMs?: number): number
  /** Ends a hold started with `beginHold(id)` (or clears all active holds when `id` is omitted). */
  endHold(id?: number): void
  /** Convenience timed hold for `ms` milliseconds (clamped to `[0, 60_000]`). */
  hold(ms: number, reason?: string): void
  /** Captures only the WebGPU `<canvas>` on the next presented frame as a WebP/PNG data URL (never captures HTML DOM). */
  captureCanvas(maxWidth?: number): Promise<string | null>
  /** Raycasts from the current view (or normalized viewport pin [u, v] in 0..1) and resolves material + geo + nearest vehicle. */
  pickAt(pin?: readonly [number, number] | null): Promise<PickInfo | null>
  /** Builds a synchronous SessionTrace snapshot without performing an async pick. */
  snapshotSync(options?: { reason?: string; pick?: PickInfo | null; voxelBox?: boolean; tags?: readonly string[] }): SessionTrace
  /** Builds a self-contained SessionTrace snapshot of the current rolling black box. */
  snapshot(options?: { reason?: string; pick?: boolean; pin?: readonly [number, number] | null; voxelBox?: boolean; tags?: readonly string[] }): Promise<SessionTrace>
  /** Captures a full FeedbackPayload (canvas screenshot + pick + frozen 30 s black-box trace) and optionally POSTs it to `/api/feedback`. */
  report(message: string, options?: { category?: string; pin?: readonly [number, number] | null; screenshot?: boolean; submit?: boolean; endpoint?: string }): Promise<{ payload: FeedbackPayload; sent: boolean; queued?: boolean; queueId?: string; id?: string; error?: string }>
  /** Submits an already-captured FeedbackPayload through the recorder's configured endpoint and logs the `feedback` event (#394). */
  submitFeedback(payload: FeedbackPayload, endpoint?: string): Promise<{ sent: boolean; queued?: boolean; queueId?: string; id?: string; error?: string }>
  /** Flushes any offline-queued feedback reports to the server. */
  flushFeedbackQueue(): Promise<{ sent: number; remaining: number }>
  /** Returns how many feedback reports are currently queued offline in IndexedDB. */
  pendingFeedbackCount(): Promise<number>
  /** Flushes the current session summary & trace to `/api/session`. */
  flush(reason?: string, beacon?: boolean): Promise<boolean>
  /** Concise health summary for playtests and dashboards. */
  summary(): SessionSummary
  /** Clears buffered keyframes, events, edits, anomalies, and stats (e.g. between playtest scenarios). */
  clear(): void
}

const KEYFRAME_MS = 200 // 5 Hz
const FAST_WATCH_MS = 100 // 10 Hz fast vehicle overlap / tunneling / solid check
const PED_WATCH_MS = 1000 // 1 Hz passive pedestrian glitch check
const HUD_WATCH_MS = 2000 // 0.5 Hz passive HUD overlap & safe-area check
const MEM_WATCH_MS = 5000 // 0.2 Hz passive JS heap growth / pressure check
export const CRASH_STORAGE_KEY = 'vw.crashbox.v1'
export const CRASH_HEARTBEAT_MS = 2000 // 0.5 Hz crash black-box heartbeat (#255)
export const CRASH_EVENTS_MAX = 20
export const CRASH_MAX_AGE_MS = 24 * 3600_000
const CRASH_MAX_BYTES = 8192
const IMMEDIATE_CRASH_EVENTS = new Set(['settings_opened', 'graphics_changed', 'device_lost', 'error', 'unhandledrejection', 'cold_draw'])
const PROMPT_CRASH_EVENTS = new Set(['blast', 'crash', 'scale_changed', 'gpu_fault', 'worker_lost', 'settings_closed', 'reset', 'garage_phase', 'latePipelineCompile'])
const NOTABLE_CRASH_EVENTS = new Set([
  'blast', 'crash', 'settings_opened', 'settings_closed', 'graphics_changed', 'scale_changed',
  'device_lost', 'gpu_fault', 'worker_lost', 'error', 'unhandledrejection', 'mount', 'dismount',
  'reset', 'feedback', 'summon', 'visibility', 'memory_pressure', 'map_opened',
  // The garage's work (features/garages.ts): an iPhone tab died at Avenue Body Shop's door and its breadcrumb could not
  // say whether the bay's work had begun (#707).
  'garage_phase', 'garage',
  // A first draw with a `march-shade` pipeline (march.ts `coldShadeDraws`): WebKit compiles its Metal then (#431, #707).
  'cold_draw',
  // Any non-studio GPU pipeline created after `loaderDismissed` (#1610 self-healing telemetry).
  'latePipelineCompile',
])
/**
 * How much the memory the crash box can see (Wasm memories and the GPU ledger) may grow past the last breadcrumb before
 * one is written at once. Jetsam kills a phone's tab with no event, and a 2 s heartbeat can miss the climb that did
 * it (#707: the tab at Avenue Body Shop's door died within about 3 s of its last breadcrumb).
 */
export const CRASH_MEMORY_JUMP_BYTES = 64 << 20
const CRASH_MEMORY_WATCH_MS = 250
const KEYFRAMES_MAX = 150 // 30 seconds at 5 Hz
const EVENTS_MAX = 300
const EDITS_MAX = 100
const ANOMALIES_MAX = 120
const GAPS_MAX = 600
const STUCK_SECONDS = 2.5
const STUCK_CELLS = 3.5 // 0.35 m

/** Where someone holding a move began to go nowhere, and for how long (seconds of the world's own time). */
export type StuckClock = { origin: [number, number] | null; elapsed: number }

/**
 * One look at someone holding a move (#304, cluster c8e58faf9b): `seconds` is how much of the world's time went by
 * since the last look, not the wall's. The world steps at most 0.1 s a frame (main.ts `fallOn`, steer.ts
 * `stepFrameClock`), so at 2 fps a car pressed for 3 s of the wall's time has been pressed for 0.6 s of its own, and
 * told back for 1.1 s it has backed for 0.2 s: too soon to call stuck. Says how long, and how far (cells), when it has
 * gone nowhere for `STUCK_SECONDS`, and starts again; else null.
 */
export function stuckFor(s: StuckClock, at: [number, number], seconds: number): { seconds: number; moved: number } | null {
  if (!s.origin) { s.origin = at; s.elapsed = 0; return null }
  const moved = Math.hypot(at[0] - s.origin[0], at[1] - s.origin[1])
  if (moved >= STUCK_CELLS) { s.origin = at; s.elapsed = 0; return null }
  s.elapsed += seconds
  if (s.elapsed < STUCK_SECONDS) return null
  const was = s.elapsed
  s.origin = at
  s.elapsed = 0
  return { seconds: was, moved }
}
const INPUT_LOCKUP_FLY_S = 2.0
const INPUT_LOCKUP_PLAY_S = 3.0
const MOVER_STEP_GRACE_MS = 200 // allow a normal round trip, including a capped 100 ms step
const STUCK_THUMB_S = 10.0
const BLUR_HELD_S = 2.0
const OVERLAP_MIN_CELLS = 4.0 // 40 cm overlap threshold
const OVERLAP_DEEP_CELLS = 8.0 // 80 cm instant overlap / high-speed tunneling threshold
const STALL_MS = 150
// `low_frame_rate` (December 8, 2026): a session held at 16 fps raised one `frame_stall` in 26 s, since no single gap
// passed 150 ms. The median gap over the last 10 s of active play is judged against the target, once a second.
const LOW_FPS_WINDOW_MS = 10_000
const LOW_FPS_RATIO = 1.25
const LOW_FPS_COOLDOWN_MS = 30_000
const LOW_FPS_EVERY_MS = 1000
/** A gap this long is a resume or a hitch (`frame_stall` reports it), not a frame rate: it is left out of the window. */
const LOW_FPS_LONG_MS = 1000
const LOW_FPS_MIN_FRAMES = 20
/** Ten seconds at 400 Hz; a full ring is judged as it is. */
const LOW_FPS_RING = 4096
const DEFAULT_TARGET_FPS = 60

/** The target a session is judged against: the pacer's rate, or 60 when it draws every refresh or none is given. */
export const targetFpsOf = (fps: number | undefined): number =>
  typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_TARGET_FPS

/** The `k`-th smallest of `a[0..n)`, in place (Hoare's selection): no allocation, average O(n). */
function selectKth(a: Float32Array, n: number, k: number): number {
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

const strOf = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined)

/** `env.gpu` (probe/tell.ts `describe`) narrowed to the adapter's four strings; undefined while unknown. */
export function reportGpuOf(env: Record<string, unknown>): ReportGpu | undefined {
  const g = env.gpu
  if (!g || typeof g !== 'object') return undefined
  const src = g as Record<string, unknown>
  const out: ReportGpu = {}
  for (const k of ['vendor', 'architecture', 'device', 'description'] as const) {
    const v = strOf(src[k], 120)
    if (v) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

const governorOf = (g: GovernorFacts | null | undefined): GovernorFacts | null =>
  g ? { role: String(g.role).slice(0, 24), scale: r2(g.scale), floor: r2(g.floor), shed: g.shed } : null

const resolutionOf = (r: ResolutionFacts | null | undefined): ResolutionFacts | null =>
  r ? { setup: String(r.setup).slice(0, 24), auto: Boolean(r.auto), autoDetected: Boolean(r.autoDetected), detected: String(r.detected).slice(0, 24), fixed: Boolean(r.fixed) } : null
const HUD_CONTROL_SELECTOR = [
  '#aim', '#hud', '#tools', '#card', '#where', '#minimap', '#ask-row', '#alpha-notice',
  '#realm .cue.on', '#realm .act :is(.use, .shoot, .reload, .aim, .up, .down, .walks, .toolkey)', '#realm .held',
  '#realm .fold', '#realm .sky', '#realm .egg-line', '#realm .lobbies',
  '[data-panel="summon"] button', '[data-panel="wand-take"] button',
  '[data-panel="living"] button', '[data-panel="drive-hud"]', '[data-panel="stunts"]',
  '[data-panel="radio-yt"]', '.police-hud .ph-wanted', '.police-hud .ph-health',
].join(', ')

const DELIBERATE_MOVE_EVENTS = new Set(['summon', 'mount', 'dismount', 'teleport', 'visit', 'district', 'district_jump', 'reset'])
const wrappedAliveListeners = new WeakMap<object, Set<(info: { thingId?: number; target?: readonly [number, number, number] | null; reason: string }) => void>>()

export function createRecorder(deps: RecorderDeps): Recorder {
  const sessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const startedEpochMs = Date.now()
  const startedAt = new Date(startedEpochMs).toISOString()
  const startedMs = performance.now()

  let enabled = true
  let releaseSha: string | null = null
  const releaseReady = Promise.resolve(deps.release()).then((r) => { releaseSha = r }, () => {})

  const keyframes: Keyframe[] = []
  const events: TraceEvent[] = []
  const edits: ReplayEdit[] = []
  const anomalies: Anomaly[] = []
  const gaps: number[] = []
  // `low_frame_rate`: active frames' gaps in a ring, copied into `lowScratch` once a second to take the median.
  const lowRing = new Float32Array(LOW_FPS_RING)
  const lowScratch = new Float32Array(LOW_FPS_RING)
  let lowHead = 0
  let lowCount = 0
  let lowJudgedAt = -Infinity
  const cooldowns = new Map<string, number>()
  const tags = new Set<string>()
  let anomalySeq = 0
  if (typeof location !== 'undefined') {
    try {
      const qs = new URLSearchParams(location.search)
      if (qs.get('fault-injection') === '1' || qs.get('faultInjection') === '1') tags.add('fault-injection')
    } catch { /* ignore invalid location.search */ }
  }

  // Crash black-box ring & persistence (#255)
  const crashBoxEnabled = deps.crashBlackbox !== false && (deps.crashBlackbox === true || deps.crashState !== undefined || deps.storage !== undefined)
  const crashStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null = (() => {
    if (!crashBoxEnabled) return null
    if (deps.storage !== undefined) return deps.storage
    try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
  })()
  const heartbeatIntervalMs = Math.max(100, Number.isFinite(deps.heartbeatMs) ? deps.heartbeatMs! : CRASH_HEARTBEAT_MS)
  const crashEvents: CrashEvent[] = []
  let recoveredCrash: CrashBreadcrumb | null = null
  let recoveredCrashAnomaly: Anomaly | null = null
  let firstCriticalAnomaly: Anomaly | null = null
  let totalAnomalyCount = 0
  const lifetimeByKind: Record<string, number> = {}
  const unreplayableEdits: Record<string, number> = {}
  let lifetimeCriticalCount = 0
  let lifetimeHighCount = 0
  let lastCrashBreadcrumb: CrashBreadcrumb | null = null
  let heartbeatSeq = 0
  let lastHeartbeatMs = -Infinity
  let lastHeartbeatWriteMs = -Infinity
  /** What the last breadcrumb counted (Wasm + GPU bytes), and when the count was last looked at. */
  let crumbMemoryBytes = 0
  let lastMemoryWatchMs = -Infinity
  const deferBreadcrumb = typeof setTimeout === 'function' && (deps.deferPeriodic ?? !deps.storage)
  let breadcrumbTimer: ReturnType<typeof setTimeout> | null = null
  let hudLayoutTimer: ReturnType<typeof setTimeout> | null = null
  const clearDeferredTimers = () => {
    if (breadcrumbTimer !== null) { clearTimeout(breadcrumbTimer); breadcrumbTimer = null }
    if (hudLayoutTimer !== null) { clearTimeout(hudLayoutTimer); hudLayoutTimer = null }
  }
  const scheduleBreadcrumb = () => {
    if (!crashStorage || pageClosed || pageHidden) return
    if (!deferBreadcrumb) {
      writeBreadcrumb(false)
      return
    }
    if (breadcrumbTimer !== null) return
    breadcrumbTimer = setTimeout(() => {
      breadcrumbTimer = null
      if (!enabled || pageClosed || pageHidden) return
      writeBreadcrumb(false)
    }, 0)
  }
  const scheduleHudLayout = () => {
    if (deps.hudLayout) {
      checkHudLayout()
      return
    }
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return
    if (typeof setTimeout !== 'function') {
      checkHudLayout()
      return
    }
    if (hudLayoutTimer !== null) return
    hudLayoutTimer = setTimeout(() => {
      hudLayoutTimer = null
      if (!enabled || pageClosed || pageHidden) return
      checkHudLayout()
    }, 0)
  }
  let pageClosed = false
  let pageHidden = typeof document !== 'undefined' && Boolean(document.hidden)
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
  let lastNearbyCarsCount = 0

  // Counters & state trackers
  let frames = 0
  let lastFlushedFrames = -1000
  let stalls = 0
  let worstGapMs = 0
  let distanceCells = 0
  let lastDistAt: [number, number] | null = null
  let blasts = 0
  let crashes = 0
  let nearMisses = 0
  let invisibleHit = 0
  let lateSectorInFrustum = 0
  const drivenIds = new Set<number>()
  let lastRidingId = 0

  let seenGpuFaults = 0
  let seenMoversLost = 0
  let seenMakersLost = 0
  let seenShadowsLost = 0
  let seenSmoothersLost = 0
  let seenTileFails = 0
  let seenPoolFull = 0
  const seenStruck = new WeakSet<object>()

  let lastKeyMs = -Infinity
  let lastFastMs = -Infinity
  let lastWatchMs = -Infinity
  let lastHudMs = -Infinity
  let lastPedMs = -Infinity
  let lastMemMs = -Infinity
  let hiddenUntil = 0

  // Harness-declared stall-suppression windows (never called during live play).
  let nextHoldId = 1
  const activeHolds = new Map<number, { reason: string; expiresAt: number }>()
  let holdUntil = 0
  let holdSpanned = false
  let lastHoldEndedAt = -Infinity

  const isHeld = (tNow: number): boolean => {
    for (const [id, h] of activeHolds) {
      if (tNow >= h.expiresAt) {
        activeHolds.delete(id)
        if (h.expiresAt > lastHoldEndedAt) lastHoldEndedAt = h.expiresAt
      }
    }
    if (activeHolds.size > 0) return true
    if (tNow < holdUntil) return true
    if (holdUntil > 0 && holdUntil > lastHoldEndedAt) lastHoldEndedAt = holdUntil
    return false
  }

  // Stuck / solid / overlap / flip / explosion / input-lockup / ped / memory persistence trackers
  const stuck: StuckClock = { origin: null, elapsed: 0 }
  // The world's own time since the last watch: the frames' steps, each at most 0.1 s, as the world steps (#304).
  let worldSinceWatch = 0
  let moverWasOverdue = false
  let solidElapsed = 0
  let flippedElapsed = 0
  let lastRidePos: { id: number; at: [number, number, number] } | null = null
  let clockNow = 0
  const pendingPlaces = new Map<number, { target: [number, number, number] | null; expiresAt: number }>()
  let untargetedTeleportUntil = -Infinity
  const overlapStreak = new Map<string, number>()

  const noteTeleport = (info?: { thingId?: number; target?: readonly [number, number, number] | null; reason?: string }) => {
    const tNow = clockNow > 0 ? clockNow : performance.now()
    const rid = deps.alive.riding?.id
    const targetId = info?.thingId ?? rid
    if (info?.thingId === undefined || info.thingId === rid || !rid) {
      lastRidePos = null
      flippedElapsed = 0
      stuck.origin = null
      stuck.elapsed = 0
      solidElapsed = 0
      lastDistAt = null
    }
    const target: [number, number, number] | null =
      info?.target && info.target.length >= 3 && info.target.every(Number.isFinite)
        ? [info.target[0], info.target[1], info.target[2]]
        : null
    if (targetId) {
      pendingPlaces.set(targetId, { target, expiresAt: tNow + 1500 })
    } else {
      untargetedTeleportUntil = Math.max(untargetedTeleportUntil, tNow + 1500)
    }
  }

  // Passively observe deliberate `alive.place()` and `alive.mount()` calls without mutating living.ts.
  if (deps.alive && typeof deps.alive === 'object') {
    let listeners = wrappedAliveListeners.get(deps.alive)
    if (!listeners) {
      listeners = new Set()
      wrappedAliveListeners.set(deps.alive, listeners)
      const aliveObj = deps.alive as unknown as {
        place?: (thing: { id: number }, at: readonly [number, number, number], rot: readonly [number, number, number, number]) => void
        mount?: (thing: { id: number } | null, opts?: unknown) => void
      }
      if (typeof aliveObj.place === 'function') {
        const origPlace = aliveObj.place
        aliveObj.place = function (thing, at, rot) {
          for (const fn of listeners!) fn({ thingId: thing?.id, target: at, reason: 'place' })
          return origPlace.call(this, thing, at, rot)
        }
      }
      if (typeof aliveObj.mount === 'function') {
        const origMount = aliveObj.mount
        aliveObj.mount = function (thing, opts) {
          for (const fn of listeners!) fn({ thingId: thing?.id, target: null, reason: 'mount' })
          return origMount.call(this, thing, opts)
        }
      }
    }
    listeners.add((info) => noteTeleport(info))
  }

  let inputLockupPose: [number, number, number] | null = null
  let inputLockupElapsed = 0
  let stuckThumbAt: [number, number] | null = null
  let stuckThumbElapsed = 0
  let blurHeldElapsed = 0

  const pedTrack = new Map<number, PedTrackEntry>()
  const pedOverlapStreak = new Map<string, number>()
  let lastPedCheckCenter: [number, number, number] | null = null
  const latestFolk: (readonly PedestrianSnap[] | null)[] = []
  const wrappedFolk = new WeakSet<(...args: unknown[]) => unknown>()

  const heapSamples: { t: number; usedMb: number; limitMb: number; resets: number }[] = []
  const resetHeaps: number[] = []
  const nativeSamples: { t: number; usedMb: number; budgetMb: number; resets: number }[] = []
  const resetNative: number[] = []
  let resetCount = 0

  let cachedSafeInsets: SafeInsets | null = null
  let safeProbeEl: HTMLDivElement | null = null

  const resolvedFeedbackEndpoint =
    deps.feedbackEndpoint !== undefined
      ? deps.feedbackEndpoint
      : (deps.endpointBase !== null ? `${deps.endpointBase}/api/feedback` : null)
  const fbQueue = deps.feedbackQueue === undefined ? createFeedbackQueue() : deps.feedbackQueue

  const sendQueuedRecord = async (rec: QueuedFeedbackRecord): Promise<{ sent: boolean; permanent?: boolean; id?: string; error?: string }> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { sent: false, error: 'offline' }
    }
    try {
      const res = await fetch(rec.endpoint, { method: 'POST', body: buildFeedbackFormData(rec) })
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { id?: string }
        return { sent: true, id: body.id }
      }
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
      return { sent: false, permanent, error: `server answered ${res.status}` }
    } catch (e) {
      return { sent: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  // Pending one-shot canvas capture callbacks resolved synchronously inside `onPresented()`
  const pendingShots: { maxWidth: number; resolve: (dataUrl: string | null) => void; timer: ReturnType<typeof setTimeout> }[] = []

  const nowT = () => Math.round(performance.now() - startedMs)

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

  const readMemorySample = (): MemorySample | null => {
    if (deps.memory) return deps.memory()
    const mem = (performance as Performance & { memory?: MemorySample }).memory
    if (!mem || !Number.isFinite(mem.usedJSHeapSize) || !Number.isFinite(mem.jsHeapSizeLimit)) return null
    return { usedJSHeapSize: mem.usedJSHeapSize, totalJSHeapSize: mem.totalJSHeapSize, jsHeapSizeLimit: mem.jsHeapSizeLimit }
  }

  const playerCell = (): [number, number, number] => {
    const r = deps.alive.rider
    if (r) return [r.at[0], r.at[1], r.at[2]]
    const f = deps.me.feet
    if (f) return [f.at[0], f.at[1], f.at[2]]
    return [deps.pose.x * 10, deps.pose.y * 10, deps.pose.z * 10]
  }

  const buildBreadcrumb = (clean: boolean): CrashBreadcrumb => {
    const p = deps.perf()
    const s = deps.settings()
    const cs = deps.crashState?.()
    const mem = readMemorySample()
    const c = playerCell()
    const riding = deps.alive.riding
    const mode: 'flying' | 'foot' | 'riding' = riding ? 'riding' : deps.me.on ? 'foot' : 'flying'
    const pageWasm = cs?.pageWasm ?? 0
    const moverWasm = cs?.moverWasm ?? 0
    const makerWasm = cs?.makerWasm ? cs.makerWasm.slice(0, 16) : []
    let totalWasm = pageWasm + moverWasm
    for (let i = 0; i < makerWasm.length; i++) totalWasm += makerWasm[i]
    const g = cs?.gpu
    const memory: CrashMemory = {
      pageWasm,
      moverWasm,
      makerWasm,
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
      sessionId,
      release: releaseSha,
      startedAt: startedEpochMs,
      at: nowEpoch,
      uptimeS: r1((performance.now() - startedMs) / 1000),
      seq: heartbeatSeq,
      clean: deviceLostInfo ? false : clean,
      ...(pageHidden && !clean ? { hidden: true } : {}),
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
        cars: lastNearbyCarsCount,
        blasts,
      },
      memory,
      events: crashEvents.slice(-CRASH_EVENTS_MAX),
    }
  }

  const writeBreadcrumb = (clean: boolean) => {
    if (breadcrumbTimer !== null) { clearTimeout(breadcrumbTimer); breadcrumbTimer = null }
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
    if (!enabled) return
    const compact = compactCrashData(data)
    crashEvents.push(compact ? { t: nowT(), kind, data: compact } : { t: nowT(), kind })
    if (crashEvents.length > CRASH_EVENTS_MAX) crashEvents.shift()
    if (!crashStorage || pageClosed || pageHidden) return
    if (IMMEDIATE_CRASH_EVENTS.has(kind)) {
      writeBreadcrumb(false)
    } else if (PROMPT_CRASH_EVENTS.has(kind) && performance.now() - lastHeartbeatWriteMs >= 250) {
      scheduleBreadcrumb()
    }
  }

  const pushEvent = (kind: string, data?: Record<string, unknown>) => {
    if (!enabled) return
    events.push(data ? { t: nowT(), kind, data } : { t: nowT(), kind })
    if (events.length > EVENTS_MAX) events.shift()
    if (NOTABLE_CRASH_EVENTS.has(kind)) pushCrashEvent(kind, data)
  }

  const pushAnomaly = (
    kind: AnomalyKind,
    severity: Severity,
    summary: string,
    detail: Record<string, unknown>,
    whereCell?: readonly [number, number, number],
    cooldownKey: string = kind,
    cooldownMs = 4000,
  ): boolean => {
    if (!enabled) return false
    const t = nowT()
    const prev = cooldowns.get(cooldownKey)
    if (prev !== undefined && t - prev < cooldownMs) return false
    cooldowns.set(cooldownKey, t)
    const street = deps.whereLabel() || undefined
    const a: Anomaly = {
      id: `a-${++anomalySeq}-${t.toString(36)}`,
      t,
      at: new Date().toISOString(),
      kind,
      severity,
      summary,
      ...(whereCell ? { where: cellToGeo(whereCell, deps, street) } : {}),
      detail,
    }
    totalAnomalyCount++
    lifetimeByKind[kind] = (lifetimeByKind[kind] ?? 0) + 1
    if (severity === 'critical') {
      lifetimeCriticalCount++
      if (!firstCriticalAnomaly) firstCriticalAnomaly = a
    } else if (severity === 'high') {
      lifetimeHighCount++
    }
    anomalies.push(a)
    if (anomalies.length > ANOMALIES_MAX) {
      // Never evict the first critical anomaly or recovered crash from the ring (#395).
      const dropIdx = anomalies.findIndex((item) => item !== firstCriticalAnomaly && item !== recoveredCrashAnomaly)
      anomalies.splice(dropIdx >= 0 ? dropIdx : 0, 1)
    }
    pushEvent('anomaly', { kind, severity, summary })
    if (kind === 'memory_pressure') pushCrashEvent('memory_pressure', { reason: detail.reason, usedMb: detail.usedMb })
    return true
  }

  const sampleVoxelAround = (center: readonly [number, number, number]) => {
    const cx = Math.floor(center[0]), cy = Math.floor(center[1]), cz = Math.floor(center[2])
    let solid = 0, below = 0, above = 0, ahead = 0
    for (let dy = -3; dy <= 18; dy += 3) {
      for (let dz = -6; dz <= 6; dz += 3) {
        for (let dx = -6; dx <= 6; dx += 3) {
          const mat = deps.worldKind(cx + dx, cy + dy, cz + dz) & 15
          if (isSolidMat(mat)) solid++
        }
      }
    }
    for (let dy = 1; dy <= 10; dy++) {
      const m = deps.worldKind(cx, cy - dy, cz) & 15
      if (isSolidMat(m)) below++
    }
    for (let dy = 14; dy <= 24; dy++) {
      const m = deps.worldKind(cx, cy + dy, cz) & 15
      if (isSolidMat(m)) above++
    }
    const v = deps.view()
    for (let step = 4; step <= 20; step += 2) {
      const m = deps.worldKind(Math.floor(cx + v.forward[0] * step), cy + 10, Math.floor(cz + v.forward[2] * step)) & 15
      if (isSolidMat(m)) ahead++
    }
    return { origin: [cx, cy, cz] as [number, number, number], solid, below, above, ahead }
  }

  const nearbyVehicles = (center: readonly [number, number, number], radius = 900): VehicleSnap[] => {
    const out: VehicleSnap[] = []
    // Always include active living controllable vehicles first (exclude handheld weapons/props without vehicle controls).
    for (const t of deps.alive.things) {
      if (!isLivingVehicle(t)) continue
      const w = deps.alive.where(t)
      if (!w || Math.hypot(w.at[0] - center[0], w.at[2] - center[2]) >= radius) continue
      const heading = Math.atan2(w.front[2], w.front[0])
      const long = t.motor.front < 2 ? t.size[0] : t.size[2]
      const wide = t.motor.front < 2 ? t.size[2] : t.size[0]
      const dmg = deps.alive.damage?.(t)
      // Actual longitudinal hull shortening from front/rear crush (cells; capped to core hull max 2.35 cells).
      const crushCells = dmg && dmg.hoodDamage > 0 ? Math.min(2.35, dmg.hoodDamage * 2.35) : 0
      out.push({
        id: -t.id, // negative IDs distinguish core living bodies from street.ts vehicles
        kind: 'living',
        model: t.controls!,
        name: t.name,
        x: r1(w.at[0]), y: r1(w.at[1]), z: r1(w.at[2]),
        heading: r3(heading),
        v: r1(Math.abs(t.state?.speed ?? 0)),
        long, wide,
        road: '', lane: 0, s: 0, wait: '', stuck: 0, blocked: false, living: true, crushCells,
      })
    }
    let livingCount = out.length
    const st = deps.street()
    if (st) {
      const snaps = st.snapshot(center[0], center[2], radius)
      lastNearbyCarsCount = livingCount + snaps.length
      snaps.sort((a, b) => Math.hypot(a.x - center[0], a.z - center[2]) - Math.hypot(b.x - center[0], b.z - center[2]))
      for (const s of snaps) {
        if (out.length >= 24) break
        out.push(s)
      }
    } else {
      lastNearbyCarsCount = livingCount
    }
    return out
  }

  /** Judges the last 10 s of active frames' gaps against the target (`low_frame_rate`); called at most once a second. */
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
    pushAnomaly(
      'low_frame_rate',
      'high',
      `Low frame rate: ${fps} fps over ${windowS} s of play (target ${Math.round(targetFps)}, gpu ${p.gpuMs.toFixed(1)} ms, cpu ${p.cpuMs.toFixed(1)} ms, scale ${p.scale.toFixed(2)})`,
      {
        fpsP50: fps, targetFps: r1(targetFps), windowS, gpuMs: r1(p.gpuMs), cpuMs: r1(p.cpuMs), scale: r2(p.scale),
        graphics: deps.settings().graphics, governor: governorOf(deps.governor?.()),
      },
      playerCell(),
      'low_frame_rate',
      LOW_FPS_COOLDOWN_MS,
    )
  }

  // Global browser error, console.error & gameplay event listeners
  ensureConsoleErrorHook()
  consoleErrorListeners.add((message, isWebGpu, stack) => {
    if (!enabled) return
    const firstLine = message.split('\n', 1)[0] || message
    pushEvent('console_error', { message: message.slice(0, 300), webgpu: isWebGpu, ...(stack ? { stack: stack.slice(0, 360) } : {}) })
    pushAnomaly(
      'console_error',
      isWebGpu ? 'critical' : 'high',
      `${isWebGpu ? 'WebGPU console error' : 'Console error'}: ${firstLine.slice(0, 140)}`,
      { message: message.slice(0, 500), webgpu: isWebGpu, ...(stack ? { stack: stack.slice(0, 2400) } : {}) },
      playerCell(),
      `console_error:${firstLine.replace(/\d+/g, '#').slice(0, 80)}`,
      3000,
    )
  })

  if (typeof window !== 'undefined') {
    window.addEventListener('error', (e) => {
      const msg = e.message || String(e.error || 'script error')
      const where = e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : ''
      const stack = String(e.error?.stack ?? '')
      pushEvent('error', { message: msg.slice(0, 300), source: where.slice(0, 200), ...(stack ? { stack: stack.slice(0, 360) } : {}) })
      pushAnomaly('runtime_error', 'critical', `Runtime error: ${msg.slice(0, 140)}`, { message: msg.slice(0, 500), source: where, stack: stack.slice(0, 2400) }, playerCell(), `runtime_error:${msg.slice(0, 80)}`, 3000)
    })
    window.addEventListener('unhandledrejection', (e) => {
      const reason = e.reason instanceof Error ? e.reason.message : String(e.reason ?? 'unhandled rejection')
      const stack = e.reason instanceof Error ? String(e.reason.stack ?? '') : ''
      pushEvent('unhandledrejection', { message: reason.slice(0, 300), ...(stack ? { stack: stack.slice(0, 360) } : {}) })
      pushAnomaly('runtime_error', 'critical', `Unhandled rejection: ${reason.slice(0, 140)}`, { message: reason.slice(0, 500), stack: stack.slice(0, 2400) }, playerCell(), `rejection:${reason.slice(0, 80)}`, 3000)
    })
    window.addEventListener('resize', () => { cachedSafeInsets = null })
    window.addEventListener('orientationchange', () => { cachedSafeInsets = null })
    document.addEventListener('visibilitychange', () => {
      pedTrack.clear()
      pedOverlapStreak.clear()
      lastPedCheckCenter = null
      latestFolk.fill(null)
      if (document.hidden) {
        hiddenUntil = performance.now() + 2000
        pageHidden = true
        pushEvent('visibility', { state: document.visibilityState })
        // Keep clean=false with hidden=true so background jetsam kills still report unclean_exit (#395).
        // Never overwrite a clean pagehide breadcrumb when visibilitychange fires after pagehide on reload/close.
        if (!pageClosed) writeBreadcrumb(false)
      } else {
        hiddenUntil = performance.now() + 1500
        pageHidden = false
        pageClosed = false
        pushEvent('visibility', { state: document.visibilityState })
        writeBreadcrumb(false)
      }
    })
    window.addEventListener('voxelwright:crash', (e) => {
      crashes++
      const detail = (e as CustomEvent).detail as Record<string, unknown> | undefined
      pushEvent('crash', detail ?? {})
    })
    window.addEventListener('voxelwright:nearmiss', (e) => {
      nearMisses++
      const detail = (e as CustomEvent).detail as Record<string, unknown> | undefined
      pushEvent('nearmiss', detail ?? {})
    })
    window.addEventListener('pagehide', () => {
      pageClosed = true
      clearDeferredTimers()
      dropTabLock()
      writeBreadcrumb(true)
      if (enabled && deps.endpointBase !== null && frames - lastFlushedFrames >= 30 && (frames > 60 || anomalies.length > 0)) {
        void self.flush('pagehide', true)
      }
    })
    window.addEventListener('pageshow', () => {
      if (pageClosed) {
        pageClosed = false
        pageHidden = typeof document !== 'undefined' && Boolean(document.hidden)
        acquireTabLock()
        if (!pageHidden) writeBreadcrumb(false)
      }
    })
    if (resolvedFeedbackEndpoint && fbQueue) {
      window.addEventListener('online', () => { void self.flushFeedbackQueue() })
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        setTimeout(() => { if (!pageClosed) void self.flushFeedbackQueue() }, 2500)
      }
    }
  }

  const checkAnomalies = (dt: number, now: number, cars: VehicleSnap[], worldDt = dt) => {
    const p = deps.perf()
    const stats = deps.worldStats()
    const mend = deps.mended()
    const center = playerCell()

    // 0. Bodies asleep with nothing under them (#370): the core counts them where each sleeper is against what is
    // under it (`Bodies::asleep_unsupported`). Nothing sleeps without support, so any at all is a fault.
    // (Those it could not judge, `unjudged`, are told with it and are no fault: on a joint that may or may not be at
    // rest, or over a tile whose fine pack was let go.)
    const adrift = p.asleepUnsupported
    if (adrift && adrift.count > 0) {
      pushAnomaly(
        'asleep_unsupported',
        'high',
        `${adrift.count} sleeping ${adrift.count === 1 ? 'body has' : 'bodies have'} nothing under ${adrift.count === 1 ? 'it' : 'them'} (first: body ${adrift.id})`,
        { count: adrift.count, id: adrift.id, at: adrift.at.map(r1), unjudged: adrift.unjudged ?? 0 },
        adrift.at,
        'asleep_unsupported',
        5000,
      )
    }

    // 1. GPU faults (rate-limited event emission so a per-frame GPU error never floods the 300-event ring, #392)
    const gFaults = deps.gpuFaults()
    if (gFaults.length > seenGpuFaults) {
      for (let i = seenGpuFaults; i < gFaults.length; i++) {
        const msg = gFaults[i]
        const normKey = msg.replace(/\s*\(x\d+\)$/, '').slice(0, 60)
        if (pushAnomaly('gpu_fault', 'critical', `WebGPU fault: ${msg.slice(0, 140)}`, { message: msg }, center, `gpu_fault:${normKey}`, 2000)) {
          pushEvent('gpu_fault', { message: msg })
        }
      }
      seenGpuFaults = gFaults.length
    }

    // 2. Worker crashes / restarts (movers, sector makers, shadow movers, streetface smoothers, #392)
    if (mend.movers > seenMoversLost) {
      seenMoversLost = mend.movers
      const mf = mend.moverFailure
      const detail: Record<string, unknown> = {
        which: 'mover',
        count: mend.movers,
        ...(mf ? { cause: mf.cause, message: mf.message, ...(mf.stack ? { stack: mf.stack } : {}) } : {}),
      }
      pushEvent('worker_lost', { which: 'mover', count: mend.movers, ...(mf ? { cause: mf.cause, message: mf.message.slice(0, 180) } : {}) })
      pushAnomaly(
        'worker_lost',
        'high',
        `Mover physics worker crashed (${mend.movers}${mf?.message ? `: ${mf.message.slice(0, 100)}` : ''})`,
        detail,
        center,
        'worker_lost:mover',
        2000,
      )
    }
    if (mend.makers > seenMakersLost) {
      seenMakersLost = mend.makers
      const f = mend.makerFailure
      const col = f && f.level !== undefined && f.sx !== undefined && f.sz !== undefined ? ` L${f.level} (${f.sx},${f.sz})` : ''
      const detail: Record<string, unknown> = {
        which: 'maker',
        count: mend.makers,
        ...(f ? {
          cause: f.cause,
          message: f.message,
          ...(f.stack ? { stack: f.stack } : {}),
          ...(f.level !== undefined ? { level: f.level } : {}),
          ...(f.sx !== undefined ? { sx: f.sx } : {}),
          ...(f.sz !== undefined ? { sz: f.sz } : {}),
        } : {}),
      }
      pushEvent('worker_lost', {
        which: 'maker',
        count: mend.makers,
        ...(f ? { cause: f.cause, message: f.message.slice(0, 180), ...(f.level !== undefined ? { level: f.level, sx: f.sx, sz: f.sz } : {}) } : {}),
      })
      pushAnomaly(
        'worker_lost',
        'high',
        `Sector maker worker crashed (${mend.makers}${f ? ` · ${f.cause}${col}: ${f.message.slice(0, 90)}` : ''})`,
        detail,
        center,
        'worker_lost:maker',
        2000,
      )
    }
    if ((mend.shadows ?? 0) > seenShadowsLost) {
      seenShadowsLost = mend.shadows!
      const reason = mend.shadowReason?.slice(0, 300)
      pushEvent('worker_lost', { which: 'shadow', count: seenShadowsLost, ...(reason ? { reason } : {}) })
      pushAnomaly(
        'worker_lost',
        'high',
        `Shadow mover worker lost (${seenShadowsLost}${reason ? `: ${reason.slice(0, 100)}` : ''})`,
        { which: 'shadow', count: seenShadowsLost, ...(reason ? { reason } : {}) },
        center,
        'worker_lost:shadow',
        2000,
      )
    }
    if ((mend.smoothers ?? 0) > seenSmoothersLost) {
      seenSmoothersLost = mend.smoothers!
      const reason = mend.smootherReason?.slice(0, 300)
      pushEvent('worker_lost', { which: 'smoother', count: seenSmoothersLost, ...(reason ? { reason } : {}) })
      pushAnomaly(
        'worker_lost',
        'high',
        `Streetfaces smoother worker lost (${seenSmoothersLost}${reason ? `: ${reason.slice(0, 100)}` : ''})`,
        { which: 'smoother', count: seenSmoothersLost, ...(reason ? { reason } : {}) },
        center,
        'worker_lost:smoother',
        2000,
      )
    }

    // 3. GPU tree pool exhaustion
    if (stats.full > seenPoolFull) {
      const delta = stats.full - seenPoolFull
      seenPoolFull = stats.full
      pushAnomaly('pool_exhausted', 'high', `GPU sector pool full (${stats.full} sectors did not fit)`, { full: stats.full, delta, poolUsed: stats.poolUsed, poolWords: stats.poolWords }, center, 'pool_exhausted', 8000)
    }

    // 4. Tile load failures
    const tFails = deps.tileFails()
    if (tFails > seenTileFails) {
      const delta = tFails - seenTileFails
      seenTileFails = tFails
      const lastError = deps.tileLastError?.() || undefined
      pushAnomaly(
        'tile_load_failure',
        'medium',
        `Tile load failed (${tFails} total${lastError ? `: ${lastError.slice(0, 100)}` : ''})`,
        { failed: tFails, delta, ...(lastError ? { lastError } : {}) },
        center,
        'tile_load_failure',
        8000,
      )
    }

    // 5. NaN / non-finite state check
    const riding = deps.alive.riding
    const rw = riding ? deps.alive.where(riding) : null
    const f = deps.me.feet
    const badPose = ![deps.pose.x, deps.pose.y, deps.pose.z, deps.pose.yaw, deps.pose.pitch].every(Number.isFinite)
    const badFoot = !!f && !f.at.every(Number.isFinite)
    const badRide = !!rw && (!rw.at.every(Number.isFinite) || !rw.rot.every(Number.isFinite))
    if (badPose || badFoot || badRide) {
      pushAnomaly('nan_state', 'critical', 'Non-finite (NaN/Infinity) world state detected', { badPose, badFoot, badRide, pose: { ...deps.pose }, foot: f?.at, ride: rw?.at }, undefined, 'nan_state', 3000)
      return
    }

    // 6. Fell through ground / out of world
    if (f || rw) {
      const cx = Math.round(center[0]), cz = Math.round(center[2])
      const ground = deps.groundAt(cx, cz)
      const tunnel = deps.tunnelY?.(cx, cz) ?? -1_000_000_000
      const inTunnel = tunnel > -1_000_000 && center[1] >= tunnel - 15
      const topMat = deps.topAt(cx, cz) & 15
      const isWater = topMat === MAT_WATER || ground <= 2
      if (center[1] < -500 || (!isWater && !inTunnel && Number.isFinite(ground) && center[1] < ground - 30)) {
        pushAnomaly(
          'fell_under_ground',
          'critical',
          `${rw ? 'Vehicle' : 'Player'} fell ${(Math.round(ground - center[1]) / 10).toFixed(1)} m below ground`,
          { y: r1(center[1]), ground: r1(ground), topMat, riding: !!rw, vehicle: riding?.name ?? null },
          center,
          'fell_under_ground',
          4000,
        )
      }
    }

    // 7. On-foot inside solid voxel
    if (deps.me.on && f && !riding && !p.paused && !p.firstStill) {
      const fx = Math.floor(f.at[0]), fy = Math.floor(f.at[1]), fz = Math.floor(f.at[2])
      const chest = deps.worldKind(fx, fy + 10, fz) & 15
      const head = deps.worldKind(fx, fy + 15, fz) & 15
      const buried = isSolidMat(chest) && isSolidMat(head)
      solidElapsed = buried ? solidElapsed + dt : 0
      if (solidElapsed >= 0.6) {
        pushAnomaly(
          'inside_solid',
          'high',
          `Player body embedded inside solid voxels (chest mat ${chest}, head mat ${head})`,
          { feet: f.at.map(r1), chestMat: chest, headMat: head, around: sampleVoxelAround(f.at) },
          f.at,
          'inside_solid',
          5000,
        )
      }
    } else {
      solidElapsed = 0
    }

    // 8. Player stuck detector (holding movement input while going nowhere)
    const flying = !deps.me.on && !riding
    const playVisible = !p.paused && !p.resting && !p.mapOpen && !p.firstStill
    const modalInput = ['typing', 'feedback', 'choosing', 'connect', 'lobbies'].includes(deps.input.top)
    const activePlay = playVisible && !flying && !modalInput
    const stick = deps.input.stick
    const holdingMove = MOVE_KEYS.some((k) => deps.input.held(k)) || Math.hypot(stick[0], stick[1]) > 0.4
    const handbraking = !!riding && (deps.input.held('Space') || (deps.alive.telemetry?.burnout ?? 0) > 0.1)
    const testingMove = holdingMove && !handbraking
    const mover = activePlay && testingMove ? deps.diagnostics?.().mover : undefined
    const moverOverdue = !!mover?.ticking && mover.waitMs >= MOVER_STEP_GRACE_MS
    // The rendered pose can repeat for seconds while a step is out (#542). The first sample
    // after a reply also spans the stall, so resume counting at the next sample.
    const movementDt = mover && (moverOverdue || moverWasOverdue) ? 0 : worldDt
    moverWasOverdue = moverOverdue
    if (activePlay && testingMove) {
      const went = stuckFor(stuck, [center[0], center[2]], movementDt)
      if (went) {
        pushAnomaly(
          'player_stuck',
          'high',
          `${riding ? `Vehicle "${riding.name}"` : 'Player'} stuck for ${went.seconds.toFixed(1)} s while holding movement input`,
          {
            seconds: r1(went.seconds),
            movedCells: r1(went.moved),
            riding: !!riding,
            vehicle: riding?.name ?? null,
            held: TRACKED_KEYS.filter((k) => deps.input.held(k)),
            around: sampleVoxelAround(center),
          },
          center,
          'player_stuck',
          6000,
        )
      }
    } else {
      stuck.origin = null
    }

    // 9. Input lockup detector (sustained movement input with exact zero pose change, stuck touch thumb, or held keys while blurred)
    const unpausedPlay = playVisible && !modalInput && deps.input.top !== 'saying'
    if (unpausedPlay) {
      if (testingMove) {
        const curPose: [number, number, number] = [deps.pose.x, deps.pose.y, deps.pose.z]
        if (!inputLockupPose) {
          inputLockupPose = curPose
          inputLockupElapsed = 0
        } else {
          const dPose = Math.hypot(curPose[0] - inputLockupPose[0], curPose[1] - inputLockupPose[1], curPose[2] - inputLockupPose[2])
          if (dPose > 0.002) {
            inputLockupPose = curPose
            inputLockupElapsed = 0
          } else {
            inputLockupElapsed += mover ? movementDt : dt
            const threshold = flying ? INPUT_LOCKUP_FLY_S : INPUT_LOCKUP_PLAY_S
            if (inputLockupElapsed >= threshold) {
              // In foot/riding mode, only treat as input_lockup when not physically blocked by solid voxels right ahead
              const around = flying ? null : sampleVoxelAround(center)
              if (flying || (around && around.ahead === 0)) {
                pushAnomaly(
                  'input_lockup',
                  'high',
                  `Input lockup: sustained movement input (${inputLockupElapsed.toFixed(1)} s) with zero pose change (mode: ${flying ? 'flying' : riding ? 'riding' : 'foot'}, top: ${deps.input.top})`,
                  {
                    reason: 'zero_pose',
                    seconds: r1(inputLockupElapsed),
                    mode: flying ? 'flying' : riding ? 'riding' : 'foot',
                    inputTop: deps.input.top,
                    locked: deps.input.locked,
                    held: TRACKED_KEYS.filter((k) => deps.input.held(k)),
                    stick: [r2(stick[0]), r2(stick[1])],
                  },
                  center,
                  `input_lockup:zero_pose:${deps.input.top}`,
                  8000,
                )
              }
              inputLockupElapsed = 0
              inputLockupPose = curPose
            }
          }
        }
      } else {
        inputLockupPose = null
        inputLockupElapsed = 0
      }

      // Stuck touch thumb detector (pointerdown without matching pointerup/pointercancel)
      const thumb = deps.input.thumb
      if (thumb) {
        const tx = thumb.at[0], ty = thumb.at[1]
        if (!stuckThumbAt || Math.hypot(tx - stuckThumbAt[0], ty - stuckThumbAt[1]) > 2) {
          stuckThumbAt = [tx, ty]
          stuckThumbElapsed = 0
        } else {
          stuckThumbElapsed += dt
          if (stuckThumbElapsed >= STUCK_THUMB_S) {
            pushAnomaly(
              'input_lockup',
              'medium',
              `Stuck touch state: thumb held stationary for ${stuckThumbElapsed.toFixed(1)} s`,
              { reason: 'stuck_touch', seconds: r1(stuckThumbElapsed), at: [Math.round(tx), Math.round(ty)], inputTop: deps.input.top },
              center,
              'input_lockup:stuck_touch',
              12000,
            )
            stuckThumbElapsed = 0
          }
        }
      } else {
        stuckThumbAt = null
        stuckThumbElapsed = 0
      }

      // Held movement keys while document has lost focus (missed keyup after window blur)
      if (typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus() && MOVE_KEYS.some((k) => deps.input.held(k))) {
        blurHeldElapsed += dt
        if (blurHeldElapsed >= BLUR_HELD_S) {
          pushAnomaly(
            'input_lockup',
            'medium',
            `Stuck key state: movement key remained held ${blurHeldElapsed.toFixed(1)} s while window unfocused`,
            { reason: 'blur_held_key', seconds: r1(blurHeldElapsed), held: MOVE_KEYS.filter((k) => deps.input.held(k)), inputTop: deps.input.top },
            center,
            'input_lockup:blur_held_key',
            10000,
          )
          blurHeldElapsed = 0
        }
      } else {
        blurHeldElapsed = 0
      }
    } else {
      inputLockupPose = null
      inputLockupElapsed = 0
      stuckThumbAt = null
      stuckThumbElapsed = 0
      blurHeldElapsed = 0
    }

    // 10. Record high-impulse solver impacts from `alive.struck`
    for (const s of deps.alive.struck) {
      if (seenStruck.has(s)) continue
      seenStruck.add(s)
      if (s.speed >= 25) {
        pushEvent('impact', { a: s.a, b: s.b, speed: r1(s.speed), push: r1(s.push), flags: s.flags, at: s.at.map(r1) })
        if (riding && s.speed >= 35 && (s.a === riding.id || s.b === riding.id)) {
          crashes++
          pushCrashEvent('crash', { speed: r1(s.speed), vehicle: riding.name })
        }
      }
    }
  }

  // Fast 10 Hz vehicle invariants (overlap / tunneling, 5-point building clipping, floating/sunk, flipped, explosion)
  const checkVehiclesFast = (fastDt: number, cars: VehicleSnap[], now: number) => {
      const riding = deps.alive.riding
      const rw = riding ? deps.alive.where(riding) : null

      // 9a. Ridden vehicle flipped upside-down or physics explosion
      if (riding && rw && rw.at.every(Number.isFinite) && rw.rot.every(Number.isFinite)) {
        const upY = 1 - 2 * (rw.rot[0] * rw.rot[0] + rw.rot[2] * rw.rot[2])
        const speed = Math.abs(riding.state?.speed ?? 0)
        if (upY < -0.35 && speed < 8) {
          flippedElapsed += fastDt
          if (flippedElapsed >= 2.0) {
            pushAnomaly(
              'vehicle_flipped',
              'medium',
              `Vehicle "${riding.name}" rolled over / upside down for ${flippedElapsed.toFixed(1)} s`,
              { id: riding.id, name: riding.name, upY: r2(upY), speed: r1(speed), at: rw.at.map(r1) },
              rw.at,
              `vehicle_flipped:${riding.id}`,
              8000,
            )
            flippedElapsed = 0
          }
        } else {
          flippedElapsed = 0
        }

        if (speed > 1100) {
          pushAnomaly(
            'physics_explosion',
            'critical',
            `Vehicle "${riding.name}" hit impossible speed ${Math.round(speed * 0.36)} km/h`,
            { id: riding.id, name: riding.name, speedCells: r1(speed), kmh: Math.round(speed * 0.36), at: rw.at.map(r1) },
            rw.at,
            `physics_explosion:speed:${riding.id}`,
            4000,
          )
        }
        const pending = pendingPlaces.get(riding.id)
        if (pending && now > pending.expiresAt) pendingPlaces.delete(riding.id)
        const activePending = pendingPlaces.get(riding.id)
        if (lastRidePos && lastRidePos.id === riding.id && fastDt > 0 && fastDt < 0.25) {
          const jump = Math.hypot(rw.at[0] - lastRidePos.at[0], rw.at[1] - lastRidePos.at[1], rw.at[2] - lastRidePos.at[2])
          if (isExplosionJump(jump, fastDt)) { // > 20 m and > 720 km/h (2000 cells/s) instantaneous teleport/launch (#393)
            const matchesTargeted = Boolean(
              activePending
              && (activePending.target === null
                || Math.hypot(rw.at[0] - activePending.target[0], rw.at[1] - activePending.target[1], rw.at[2] - activePending.target[2]) <= Math.max(250, jump * 0.5)),
            )
            const matchesUntargeted = !activePending && now <= untargetedTeleportUntil
            if (matchesTargeted) {
              pendingPlaces.delete(riding.id)
            } else if (matchesUntargeted) {
              untargetedTeleportUntil = -Infinity
            } else {
              pushAnomaly(
                'physics_explosion',
                'critical',
                `Vehicle "${riding.name}" jumped ${(jump / 10).toFixed(1)} m in ${Math.round(fastDt * 1000)} ms`,
                { id: riding.id, name: riding.name, jumpCells: r1(jump), dtMs: Math.round(fastDt * 1000), from: lastRidePos.at.map(r1), to: rw.at.map(r1) },
                rw.at,
                `physics_explosion:jump:${riding.id}`,
                4000,
              )
            }
          }
        }
        if (activePending?.target) {
          const toTarget = Math.hypot(rw.at[0] - activePending.target[0], rw.at[1] - activePending.target[1], rw.at[2] - activePending.target[2])
          if (toTarget <= 120) pendingPlaces.delete(riding.id)
        } else if (activePending && !lastRidePos) {
          // Synchronous untargeted teleport/mount already observed at its new pose; clear pending so a subsequent real jump fires.
          pendingPlaces.delete(riding.id)
        }
        if (!lastRidePos && now <= untargetedTeleportUntil) untargetedTeleportUntil = -Infinity
        lastRidePos = { id: riding.id, at: [rw.at[0], rw.at[1], rw.at[2]] }
      } else {
        flippedElapsed = 0
        lastRidePos = null
      }

      // 9b. Vehicle-vehicle overlap / high-speed tunneling, 5-point building clipping, floating/sunk
      const activePairs = new Set<string>()
      const checkable = cars.filter((c) => !(c.kind !== 'living' && c.living))
      for (let i = 0; i < checkable.length; i++) {
        const a = checkable[i]
        // Traffic car stuck / gridlocked on unblocked road
        if (isVehicleStuckAnomaly(a)) {
          pushAnomaly(
            'vehicle_stuck',
            'medium',
            `Traffic ${a.name} stuck ${a.stuck.toFixed(1)} s on road ${a.road || '?'} (wait: ${a.wait || 'none'}${a.waitReason ? `, reason: ${a.waitReason}` : ''})`,
            { id: a.id, name: a.name, model: a.model, road: a.road, lane: a.lane, s: a.s, stuck: a.stuck, wait: a.wait, ...(a.waitReason ? { waitReason: a.waitReason } : {}) },
            [a.x, a.y, a.z],
            `vehicle_stuck:${a.id}`,
            15000,
          )
        }

        // 5-point solid building intrusion check (living cars at any speed + moving traffic cars)
        if (a.kind === 'living' || (a.kind === 'traffic' && a.v > 2)) {
          const fx = Math.cos(a.heading), fz = Math.sin(a.heading)
          const rx = -fz, rz = fx
          const hl = a.long * 0.38, hw = a.wide * 0.38
          const by = Math.floor(a.kind === 'living' ? a.y : a.y + 8)
          const pts: [number, number][] = [
            [a.x, a.z],
            [a.x + fx * hl + rx * hw, a.z + fz * hl + rz * hw],
            [a.x + fx * hl - rx * hw, a.z + fz * hl - rz * hw],
            [a.x - fx * hl + rx * hw, a.z - fz * hl + rz * hw],
            [a.x - fx * hl - rx * hw, a.z - fz * hl - rz * hw],
          ]
          let hitMat = 0, hitPts = 0
          for (const [px, pz] of pts) {
            const m = deps.worldKind(Math.floor(px), by, Math.floor(pz)) & 15
            if (BUILDING_MATERIALS.has(m)) { hitMat = m; hitPts++ }
          }
          // Require >= 2 sample points inside building voxels (or center embedded) so grazing a kerb never false-positives
          const centerMat = deps.worldKind(Math.floor(a.x), by, Math.floor(a.z)) & 15
          if (BUILDING_MATERIALS.has(centerMat) || hitPts >= 2) {
            pushAnomaly(
              'vehicle_in_solid',
              'high',
              `Vehicle ${a.name} [${a.kind}] embedded in solid building (mat ${hitMat}, ${hitPts}/5 pts)`,
              { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, v: a.v, material: hitMat, hitPts },
              [a.x, a.y, a.z],
              `vehicle_in_solid:${a.id}`,
              6000,
            )
          }
        }

        // Street vehicle floating in mid-air or sunk deep into terrain (ignore unloaded BED = -30 terrain squares)
        if (a.kind === 'traffic' || a.kind === 'parked') {
          const rx = Math.round(a.x), rz = Math.round(a.z)
          const rawG = deps.groundAt(rx, rz)
          const tunY = deps.tunnelY?.(rx, rz) ?? -1_000_000_000
          const g = tunY > -1_000_000 && a.y < rawG - 10 ? tunY : rawG
          const topMat = deps.topAt(rx, rz) & 15
          if (Number.isFinite(g) && g > -25 && topMat !== MAT_WATER && topMat !== MAT_LEAVES) {
            const dy = a.y - g
            if (dy < -8) {
              pushAnomaly(
                'vehicle_ground_glitch',
                'medium',
                `${a.kind} ${a.name} sunk ${(Math.abs(dy) / 10).toFixed(1)} m into ground`,
                { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, y: a.y, ground: r1(g), deltaCells: r1(dy) },
                [a.x, a.y, a.z],
                `vehicle_ground_glitch:${a.id}`,
                15000,
              )
            } else if (dy > 12) {
              // Confirm empty air below wheels (not standing on a bridge/overpass deck)
              let support = false
              for (let k = 1; k <= 8; k++) {
                if ((deps.worldKind(Math.floor(a.x), Math.floor(a.y) - k, Math.floor(a.z)) & 15) !== 0) { support = true; break }
              }
              if (!support) {
                pushAnomaly(
                  'vehicle_ground_glitch',
                  'medium',
                  `${a.kind} ${a.name} floating ${(dy / 10).toFixed(1)} m above ground`,
                  { id: a.id, kind: a.kind, name: a.name, model: a.model, road: a.road, y: a.y, ground: r1(g), deltaCells: r1(dy) },
                  [a.x, a.y, a.z],
                  `vehicle_ground_glitch:${a.id}`,
                  15000,
                )
              }
            }
          }
        }

        // Pairwise 2D SAT overlap / high-speed pass-through detection
        for (let j = i + 1; j < checkable.length; j++) {
          const b = checkable[j]
          if (Math.abs(a.x - b.x) > 120 || Math.abs(a.z - b.z) > 120 || Math.abs(a.y - b.y) > 25) continue
          if (a.kind === 'parked' && b.kind === 'parked') continue
          // Core hull shortening applies to front/rear faces (longitudinal axis only, cells); side bounds stay full width.
          const aHalfLong = Math.max(2, a.long * 0.5 - (a.crushCells ?? 0) * 0.5)
          const bHalfLong = Math.max(2, b.long * 0.5 - (b.crushCells ?? 0) * 0.5)
          const pen = obbPenetration(a.x, a.z, a.heading, aHalfLong, a.wide * 0.5, b.x, b.z, b.heading, bHalfLong, b.wide * 0.5)
          if (pen >= OVERLAP_MIN_CELLS) {
            const pairKey = a.id < b.id ? `${a.id}:${b.id}` : `${b.id}:${a.id}`
            activePairs.add(pairKey)
            const streak = (overlapStreak.get(pairKey) ?? 0) + 1
            overlapStreak.set(pairKey, streak)
            // Deep overlap (>= 0.8 m) fires immediately to catch high-speed tunneling; >= 0.4 m requires 2 ticks (0.2 s)
            if (pen >= OVERLAP_DEEP_CELLS || streak >= 2) {
              const mid: [number, number, number] = [(a.x + b.x) * 0.5, (a.y + b.y) * 0.5, (a.z + b.z) * 0.5]
              pushAnomaly(
                'vehicle_overlap',
                'high',
                `Vehicles overlapping (${a.name} [${a.kind}] & ${b.name} [${b.kind}], depth ${(pen / 10).toFixed(2)} m)`,
                {
                  penetrationCells: r1(pen),
                  streak,
                  a: { id: a.id, kind: a.kind, model: a.model, name: a.name, x: a.x, y: a.y, z: a.z, heading: a.heading, v: a.v, road: a.road, lane: a.lane, s: a.s },
                  b: { id: b.id, kind: b.kind, model: b.model, name: b.name, x: b.x, y: b.y, z: b.z, heading: b.heading, v: b.v, road: b.road, lane: b.lane, s: b.s },
                },
                mid,
                `vehicle_overlap:${pairKey}`,
                5000,
              )
            }
          }
        }
      }
      for (const k of overlapStreak.keys()) if (!activePairs.has(k)) overlapStreak.delete(k)
  }

  // Passive 0.5 Hz HUD overlap & safe-area check (reads cached env(safe-area-inset-*) + visible HUD control rects)
  const readSafeInsets = (): SafeInsets => {
    if (cachedSafeInsets) return cachedSafeInsets
    if (typeof document === 'undefined' || !document.body) return { top: 0, right: 0, bottom: 0, left: 0 }
    if (!safeProbeEl || !safeProbeEl.isConnected) {
      safeProbeEl = document.createElement('div')
      safeProbeEl.setAttribute('aria-hidden', 'true')
      safeProbeEl.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px);'
      document.body.append(safeProbeEl)
    }
    const cs = getComputedStyle(safeProbeEl)
    cachedSafeInsets = {
      top: parseFloat(cs.paddingTop) || 0,
      right: parseFloat(cs.paddingRight) || 0,
      bottom: parseFloat(cs.paddingBottom) || 0,
      left: parseFloat(cs.paddingLeft) || 0,
    }
    return cachedSafeInsets
  }

  const labelHudElement = (el: Element): string => {
    if (el.id) return `#${el.id}`
    const panel = el.closest('[data-panel]')
    if (panel) {
      const pName = panel.getAttribute('data-panel')
      return el === panel ? `[data-panel="${pName}"]` : `[data-panel="${pName}"] ${el.tagName.toLowerCase()}`
    }
    const cls = [...el.classList].filter((c) => !c.startsWith('vx-')).slice(0, 2).join('.')
    return cls ? `.${cls}` : el.tagName.toLowerCase()
  }

  const checkHudLayout = () => {
    const p = deps.perf()
    if (p.paused || p.resting || p.mapOpen || p.firstStill || (typeof document !== 'undefined' && document.documentElement.classList.contains('first'))) return
    let layout: { items: HudRect[]; viewport: [number, number]; safe: SafeInsets } | null = null
    if (deps.hudLayout) {
      layout = deps.hudLayout()
    } else if (typeof document !== 'undefined' && !document.hidden && typeof document.getElementById === 'function' && typeof document.querySelectorAll === 'function') {
      // Skip while a mobile virtual keyboard or page scroll temporarily shifts fixed HUD chrome off-screen
      if (document.getElementById('ask')?.classList.contains('open')) return
      if (typeof window !== 'undefined') {
        if (Math.abs(window.scrollY || 0) > 4) return
        const vv = window.visualViewport
        if (vv && innerHeight > 0 && (vv.height < innerHeight * 0.8 || Math.abs(vv.offsetTop) > 4)) return
      }
      const appH = getComputedStyle(document.documentElement).getPropertyValue('--app-h')
        || document.documentElement.style?.getPropertyValue('--app-h')
      const [vw, vh] = effectiveHudViewport(innerWidth, innerHeight, appH)
      if (vw < 100 || vh < 100) return
      const safe = readSafeInsets()
      const els = [...document.querySelectorAll(HUD_CONTROL_SELECTOR)]
      const visible: Element[] = []
      const visibleRects: DOMRect[] = []
      for (const el of els) {
        if (el.closest('[hidden]')) continue
        const checkVis = (el as Element & { checkVisibility?: (opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean }).checkVisibility
        if (typeof checkVis === 'function') {
          if (!checkVis.call(el, { visibilityProperty: true, opacityProperty: true })) continue
        } else {
          const cs = getComputedStyle(el)
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue
        }
        const b = el.getBoundingClientRect()
        if (b.width <= 1 || b.height <= 1) continue
        visible.push(el)
        visibleRects.push(b)
      }
      // Drop elements contained inside another selected element so ancestor/child never clash with themselves;
      // reuse already-measured DOMRects to avoid a duplicate getBoundingClientRect() sweep.
      const items: HudRect[] = []
      for (let i = 0; i < visible.length; i++) {
        const el = visible[i]
        let nested = false
        for (let j = 0; j < visible.length; j++) {
          if (i !== j && visible[j].contains(el)) { nested = true; break }
        }
        if (nested) continue
        const b = visibleRects[i]
        items.push({
          name: labelHudElement(el),
          left: b.left,
          top: b.top,
          right: b.right,
          bottom: b.bottom,
          reticle: el.id === 'aim',
          modal: el.matches('#realm .sky, #alpha-notice'),
        })
      }
      layout = { items, viewport: [vw, vh], safe }
    }
    if (!layout || !layout.items.length) return
    const { overlaps, safeViolations } = auditHudLayout(layout.items, layout.viewport, layout.safe)
    const center = playerCell()
    for (const ov of overlaps) {
      const pairKey = ov.a < ov.b ? `${ov.a}:${ov.b}` : `${ov.b}:${ov.a}`
      pushAnomaly(
        'hud_overlap',
        ov.reticle ? 'high' : 'medium',
        `HUD overlap: ${ov.a} collides with ${ov.b} (${ov.overlapPx} px²)`,
        { a: ov.a, b: ov.b, overlapPx: ov.overlapPx, reticle: ov.reticle, rectA: ov.rectA, rectB: ov.rectB, viewport: layout.viewport },
        center,
        `hud_overlap:${pairKey}`,
        10_000,
      )
    }
    for (const sv of safeViolations) {
      pushAnomaly(
        'hud_safe_area',
        sv.clippedOutside ? 'high' : 'medium',
        `HUD safe-area violation: ${sv.element} (${sv.edges.join(', ')})`,
        { element: sv.element, edges: sv.edges, clippedOutside: sv.clippedOutside, rect: sv.rect, viewport: layout.viewport, safe: layout.safe },
        center,
        `hud_safe_area:${sv.element}:${sv.edges.join(',')}`,
        10_000,
      )
    }
  }

  // Passive 1 Hz pedestrian glitch detector (observes engine.folk.from without extra simulation calls)
  const syncFolkObservers = () => {
    const folk = (globalThis as unknown as { engine?: { folk?: { from?: ((...args: unknown[]) => readonly PedestrianSnap[])[] } } }).engine?.folk
    const from = folk?.from
    if (!Array.isArray(from)) return
    for (let i = 0; i < from.length; i++) {
      const fn = from[i]
      if (typeof fn !== 'function' || wrappedFolk.has(fn)) continue
      const slot = i
      const wrapped = (viewArg: unknown, secArg: unknown) => {
        const res = fn(viewArg, secArg)
        latestFolk[slot] = Array.isArray(res) ? res : null
        return res
      }
      wrappedFolk.add(wrapped)
      from[i] = wrapped
    }
    if (latestFolk.length > from.length) latestFolk.length = from.length
  }

  const checkPedestrians = (now: number) => {
    const p = deps.perf()
    if (p.paused || p.resting || p.mapOpen || p.firstStill) return
    if (now <= hiddenUntil) {
      pedTrack.clear()
      pedOverlapStreak.clear()
      lastPedCheckCenter = null
      latestFolk.fill(null)
      return
    }
    const gEng = (globalThis as { engine?: { rewind?: { state?: string }; interiors?: { active?: boolean } } }).engine
    if (gEng?.rewind?.state === 'frozen' || gEng?.interiors?.active) {
      pedTrack.clear()
      pedOverlapStreak.clear()
      lastPedCheckCenter = null
      return
    }
    let peds: PedestrianSnap[] = []
    if (deps.pedestrians) {
      peds = [...deps.pedestrians()]
    } else {
      syncFolkObservers()
      for (const batch of latestFolk) {
        if (!batch || !batch.length) continue
        for (let i = 0; i < batch.length; i++) peds.push(batch[i])
      }
    }
    if (!peds.length) return
    const center = playerCell()
    if (lastPedCheckCenter && Math.hypot(center[0] - lastPedCheckCenter[0], center[2] - lastPedCheckCenter[2]) > 500) {
      pedTrack.clear()
      pedOverlapStreak.clear()
    }
    lastPedCheckCenter = [center[0], center[1], center[2]]
    const findings = detectPedestrianGlitches(peds, pedTrack, pedOverlapStreak, now, deps.groundAt, deps.topAt, center, 600, deps.me.figure?.seed)
    for (const f of findings) {
      pushAnomaly('pedestrian_glitch', f.severity, f.summary, f.detail, f.at, f.cooldownKey, 8000)
    }
  }

  // Passive 0.2 Hz (+ on reset) memory pressure / leak detector: JS heap (Chromium) + WASM/GPU budget (all browsers incl. iPhone Safari, #395).
  // Phone default matches `engine/test/phone-memory.mjs` BUDGET.total (1200 MiB, leaving headroom under the 2048 MiB iOS jetsam limit;
  // normal phone play peaks around ~440 MiB WASM+GPU).
  const nativeBudgetBytes = deps.memoryBudgetBytes ?? (DEVICE === 'phone' ? 1200 << 20 : TIER === 'tablet' ? 1600 << 20 : 2560 << 20)
  const checkNativeMemory = (now: number, trigger: 'periodic' | 'reset', center: readonly [number, number, number]) => {
    const cs = deps.crashState?.()
    if (!cs || nativeBudgetBytes <= 0) return
    let wasmBytes = (cs.pageWasm || 0) + (cs.moverWasm || 0)
    if (Array.isArray(cs.makerWasm)) for (let i = 0; i < cs.makerWasm.length; i++) wasmBytes += cs.makerWasm[i] || 0
    const gpuBytes = cs.gpu?.totalBytes ?? 0
    const totalBytes = wasmBytes + gpuBytes
    if (totalBytes <= 0) return
    const usedMb = r1(totalBytes / 1048576)
    const budgetMb = r1(nativeBudgetBytes / 1048576)
    const wasmMb = r1(wasmBytes / 1048576)
    const gpuMb = r1(gpuBytes / 1048576)
    const ratio = totalBytes / nativeBudgetBytes

    if (ratio >= 0.85) {
      pushAnomaly(
        'memory_pressure',
        'high',
        `WASM+GPU memory near budget (${usedMb} / ${budgetMb} MB, ${Math.round(ratio * 100)}%: WASM ${wasmMb} MB, GPU ${gpuMb} MB)`,
        { reason: 'wasm_gpu_budget', usedMb, budgetMb, wasmMb, gpuMb, pct: Math.round(ratio * 100), resets: resetCount },
        center,
        'memory_pressure:wasm_gpu_budget',
        15_000,
      )
    }
    if (trigger === 'reset') {
      nativeSamples.length = 0
      resetNative.push(usedMb)
      if (resetNative.length > 12) resetNative.shift()
      if (resetNative.length >= 3) {
        const growth = resetNative[resetNative.length - 1] - resetNative[0]
        if (growth >= 48) {
          pushAnomaly(
            'memory_pressure',
            'high',
            `WASM+GPU memory grew +${r1(growth)} MB across ${resetNative.length} resets (${resetNative[0]} -> ${usedMb} MB)`,
            { reason: 'wasm_gpu_reset_leak', growthMb: r1(growth), usedMb, wasmMb, gpuMb, firstResetMb: resetNative[0], resets: resetCount },
            center,
            'memory_pressure:wasm_gpu_reset_leak',
            15_000,
          )
        }
      }
      return
    }
    nativeSamples.push({ t: now, usedMb, budgetMb, resets: resetCount })
    if (nativeSamples.length > 36) nativeSamples.shift()
    if (nativeSamples.length >= 6) {
      const tail = nativeSamples.slice(-6)
      let monotonic = true
      for (let i = 1; i < tail.length; i++) {
        if (tail[i].usedMb <= tail[i - 1].usedMb + 0.5) { monotonic = false; break }
      }
      const netMb = tail[tail.length - 1].usedMb - tail[0].usedMb
      if (monotonic && (netMb >= 120 || (netMb >= 48 && ratio >= 0.50))) {
        pushAnomaly(
          'memory_pressure',
          'medium',
          `Sustained WASM+GPU growth (+${r1(netMb)} MB across ${tail.length} samples -> ${usedMb} / ${budgetMb} MB)`,
          { reason: 'wasm_gpu_growth', netMb: r1(netMb), usedMb, wasmMb, gpuMb, budgetMb, samples: tail.length },
          center,
          'memory_pressure:wasm_gpu_growth',
          20_000,
        )
      }
    }
  }

  const checkMemory = (now: number, trigger: 'periodic' | 'reset') => {
    const center = playerCell()
    checkNativeMemory(now, trigger, center)
    const mem = readMemorySample()
    if (!mem || mem.jsHeapSizeLimit <= 0) return
    const usedMb = r1(mem.usedJSHeapSize / 1048576)
    const limitMb = r1(mem.jsHeapSizeLimit / 1048576)
    const ratio = mem.usedJSHeapSize / mem.jsHeapSizeLimit

    if (ratio >= 0.85) {
      pushAnomaly(
        'memory_pressure',
        'high',
        `JS heap near limit (${usedMb} / ${limitMb} MB, ${Math.round(ratio * 100)}%)`,
        { reason: 'heap_limit', usedMb, limitMb, pct: Math.round(ratio * 100), resets: resetCount },
        center,
        'memory_pressure:heap_limit',
        15_000,
      )
    }

    if (trigger === 'reset') {
      // Clear periodic samples across reset reloads so GC sawtooth across world rebuilds never falsely fires periodic checks.
      heapSamples.length = 0
      resetHeaps.push(usedMb)
      if (resetHeaps.length > 12) resetHeaps.shift()
      if (resetHeaps.length >= 3) {
        const growth = resetHeaps[resetHeaps.length - 1] - resetHeaps[0]
        if (growth >= 64) {
          pushAnomaly(
            'memory_pressure',
            'high',
            `JS heap grew +${r1(growth)} MB across ${resetHeaps.length} world resets (${resetHeaps[0]} -> ${usedMb} MB)`,
            { reason: 'reset_leak', growthMb: r1(growth), usedMb, firstResetMb: resetHeaps[0], resets: resetCount, resetHeaps: [...resetHeaps] },
            center,
            'memory_pressure:reset_leak',
            15_000,
          )
        }
      }
      return
    }

    const prev = heapSamples.length ? heapSamples[heapSamples.length - 1] : null
    heapSamples.push({ t: now, usedMb, limitMb, resets: resetCount })
    if (heapSamples.length > 36) heapSamples.shift()

    const deltaMb = prev ? usedMb - prev.usedMb : 0
    if (prev && (deltaMb >= 700 || (deltaMb >= 180 && ratio >= 0.35))) {
      pushAnomaly(
        'memory_pressure',
        'medium',
        `JS heap allocation spike (+${r1(deltaMb)} MB -> ${usedMb} MB)`,
        { reason: 'spike', deltaMb: r1(deltaMb), usedMb, prevMb: prev.usedMb, limitMb },
        center,
        'memory_pressure:spike',
        15_000,
      )
    }
    if (heapSamples.length >= 6) {
      const tail = heapSamples.slice(-6)
      let monotonic = true
      for (let i = 1; i < tail.length; i++) {
        if (tail[i].usedMb <= tail[i - 1].usedMb + 0.5) { monotonic = false; break }
      }
      const netMb = tail[tail.length - 1].usedMb - tail[0].usedMb
      if (monotonic && (netMb >= 900 || (netMb >= 180 && ratio >= 0.30))) {
        pushAnomaly(
          'memory_pressure',
          'medium',
          `Sustained JS heap growth (+${r1(netMb)} MB across ${tail.length} samples -> ${usedMb} MB)`,
          { reason: 'sustained_growth', netMb: r1(netMb), usedMb, startMb: tail[0].usedMb, samples: tail.length, limitMb },
          center,
          'memory_pressure:sustained_growth',
          20_000,
        )
      }
    }
  }

  const self: Recorder = {
    sessionId,
    get endpointBase() { return deps.endpointBase },
    get feedbackEndpoint() { return resolvedFeedbackEndpoint },
    get anomalies() { return anomalies },
    get events() { return events },
    get keyframes() { return keyframes },
    get edits() { return edits },
    get tags() { return [...tags] },
    get recoveredCrash() { return recoveredCrash },
    get crashBreadcrumb() { return lastCrashBreadcrumb },
    get heartbeats() { return heartbeatSeq },
    get enabled() { return enabled },
    set enabled(v: boolean) {
      enabled = v
      if (!v) {
        clearDeferredTimers()
        dropTabLock()
      } else if (!pageClosed && !deviceLostInfo) acquireTabLock()
    },

    tag(name) {
      const clean = String(name ?? '').trim().slice(0, 64)
      if (clean) tags.add(clean)
    },

    frame(dt, gapMs, now, rawPerf) {
      if (!enabled) return
      frames++
      worldSinceWatch += dt
      const p = deps.perf()
      const perfNow = performance.now()
      const heldNow = isHeld(perfNow)
      const recordFrameStall = (stallMs: number) => {
        stalls++
        const rawCpuMs = p.rawCpuMs ?? rawPerf?.rawCpuMs
        const lapsSrc = p.laps ?? rawPerf?.laps
        let lapsDetail: Record<string, number> | undefined
        if (lapsSrc) {
          const picked: Record<string, number> = {}
          for (const k of ['update', 'street', 'fallOn', 'draw', 'present'] as const) {
            const v = lapsSrc[k]
            if (typeof v === 'number' && Number.isFinite(v)) picked[k] = r1(v)
          }
          for (const [k, v] of Object.entries(lapsSrc)) {
            if (!(k in picked) && typeof v === 'number' && Number.isFinite(v) && v >= 0.5) picked[k] = r1(v)
          }
          if (Object.keys(picked).length) lapsDetail = picked
        }
        pushAnomaly(
          'frame_stall',
          'medium',
          `Frame stall ${Math.round(stallMs)} ms (gpu ${p.gpuMs.toFixed(1)} ms, bodies ${p.bodies})`,
          {
            gapMs: r1(stallMs), gpuMs: r1(p.gpuMs), cpuMs: r1(p.cpuMs),
            ...(rawCpuMs !== undefined && Number.isFinite(rawCpuMs) ? { rawCpuMs: r1(rawCpuMs) } : {}),
            ...(p.workCpuMs !== undefined ? { workCpuMs: r1(p.workCpuMs) } : {}),
            ...(p.presentWaitMs !== undefined ? { presentWaitMs: r1(p.presentWaitMs) } : {}),
            ...(lapsDetail ? { laps: lapsDetail } : {}),
            scale: r2(p.scale), bodies: p.bodies, loose: p.loose,
          },
          playerCell(),
          'frame_stall',
          5000,
        )
      }
      if (heldNow) {
        holdSpanned = true
      } else {
        const spanned = holdSpanned
        holdSpanned = false
        const active = !p.paused && !p.resting && !p.mapOpen && now > hiddenUntil
        if (active) {
          if (spanned) {
            // First frame after a harness hold ended: its rAF gap spans the held window.
            // Only report a stall if unheld time *after* the hold itself exceeded STALL_MS.
            const postHoldMs = Math.min(gapMs, Math.max(0, perfNow - lastHoldEndedAt))
            if (postHoldMs > STALL_MS && now - startedMs > 3000) recordFrameStall(postHoldMs)
          } else {
            gaps.push(gapMs)
            if (gaps.length > GAPS_MAX) gaps.shift()
            if (gapMs > worstGapMs) worstGapMs = gapMs
            if (gapMs > STALL_MS && now - startedMs > 3000) recordFrameStall(gapMs)
            // A long gap is left out, not a reset: a 16 fps session that hitches every few seconds is still slow.
            if (gapMs >= 0 && gapMs <= LOW_FPS_LONG_MS) {
              lowRing[lowHead] = gapMs
              lowHead = (lowHead + 1) % LOW_FPS_RING
              if (lowCount < LOW_FPS_RING) lowCount++
            }
            if (now - lowJudgedAt >= LOW_FPS_EVERY_MS && now - startedMs > LOW_FPS_WINDOW_MS) {
              lowJudgedAt = now
              judgeFrameRate(p)
            }
          }
        }
      }

      clockNow = now
      // Track vehicle mount / dismount transitions
      const riding = deps.alive.riding
      const rid = riding?.id ?? 0
      if (rid !== lastRidingId) {
        lastRidePos = null
        if (rid && riding) {
          drivenIds.add(rid)
          const w = deps.alive.where(riding)
          pushEvent('mount', { id: rid, name: riding.name, ref: riding.ref, at: w?.at.map(r1) })
        } else if (lastRidingId) {
          pushEvent('dismount', { id: lastRidingId, at: playerCell().map(r1) })
        }
        lastRidingId = rid
      }

      // Distance traveled
      const c = playerCell()
      if (Number.isFinite(c[0]) && Number.isFinite(c[2])) {
        if (lastDistAt) {
          const step = Math.hypot(c[0] - lastDistAt[0], c[2] - lastDistAt[1])
          if (step < 500) distanceCells += step
        }
        lastDistAt = [c[0], c[2]]
      }

      // 10 Hz fast vehicle overlap / tunneling / solid check, sharing `cars` on 5 Hz keyframe ticks
      const wantKey = now - lastKeyMs >= KEYFRAME_MS
      const wantFast = now - lastFastMs >= FAST_WATCH_MS
      if (wantKey || wantFast) {
        const cars = nearbyVehicles(c, 900)
        if (wantFast) {
          const fastDt = lastFastMs > 0 ? Math.min(0.5, (now - lastFastMs) / 1000) : dt
          lastFastMs = now
          checkVehiclesFast(fastDt, cars, now)
        }
        if (wantKey) {
          const watchDt = lastWatchMs > 0 ? Math.min(1, (now - lastWatchMs) / 1000) : dt
          const worldDt = Math.min(watchDt, worldSinceWatch)
          worldSinceWatch = 0
          lastKeyMs = now
          lastWatchMs = now
          const stats = deps.worldStats()
          const f = deps.me.feet
          const rw = riding ? deps.alive.where(riding) : null
          const tel = deps.alive.telemetry
          const dmg = riding ? deps.alive.damage(riding) : null
          const held = deps.input.top === 'typing' || deps.input.top === 'feedback' ? [] : TRACKED_KEYS.filter((k) => deps.input.held(k))
          const st = deps.street()

          keyframes.push({
            t: nowT(),
            dt: r1(dt * 1000),
            clock: r2(deps.clock()),
            mode: riding ? 'riding' : deps.me.on ? 'foot' : 'flying',
            inputTop: deps.input.top,
            pose: [r2(deps.pose.x), r2(deps.pose.y), r2(deps.pose.z), r3(deps.pose.yaw), r3(deps.pose.pitch), r1(deps.fov())],
            input: { held, stick: [r2(deps.input.stick[0]), r2(deps.input.stick[1])] },
            foot: f ? { at: [r1(f.at[0]), r1(f.at[1]), r1(f.at[2])], yaw: r3(f.yaw), speed: r1(f.speed), aloft: deps.me.aloft, canopy: deps.me.canopy } : null,
            ride: riding && rw ? {
              id: riding.id, name: riding.name, ...(riding.ref ? { ref: riding.ref } : {}),
              at: [r1(rw.at[0]), r1(rw.at[1]), r1(rw.at[2])],
              rot: [r3(rw.rot[0]), r3(rw.rot[1]), r3(rw.rot[2]), r3(rw.rot[3])],
              front: [r3(rw.front[0]), r3(rw.front[1]), r3(rw.front[2])],
              kmh: r1(tel?.kmh ?? Math.abs(riding.state?.speed ?? 0) * 0.36),
              gear: tel?.gear ?? 0, rpm: r2(tel?.rpm ?? 0), slip: r2(tel?.slip ?? 0),
              drifting: !!tel?.drifting, surface: tel?.surface ?? 'paved',
              dents: dmg?.impactCount ?? 0,
            } : null,
            perf: {
              frameMs: r1(p.frameMs), gpuMs: r1(p.gpuMs),
              ...(p.totalGpuMs !== undefined ? { totalGpuMs: r1(p.totalGpuMs) } : {}),
              cpuMs: r1(p.cpuMs),
              ...(p.workCpuMs !== undefined ? { workCpuMs: r1(p.workCpuMs) } : {}),
              ...(p.presentWaitMs !== undefined ? { presentWaitMs: r1(p.presentWaitMs) } : {}),
              scale: r2(p.scale),
              wanted: stats.wanted, stale: stats.stale,
              poolPct: stats.poolWords ? Math.round((stats.poolUsed / stats.poolWords) * 100) : 0,
              poolFull: stats.full, bodies: p.bodies, loose: p.loose, burning: p.burning,
            },
            cars,
            streetRng: st ? st.rng : null,
          })
          if (keyframes.length > KEYFRAMES_MAX) keyframes.shift()

          checkAnomalies(watchDt, now, cars, worldDt)
        }
      }

      // Low-frequency passive detectors: run at most one per frame (else-if) so 1 Hz pedestrian,
      // 0.5 Hz HUD layout (DOM reads), 0.2 Hz heap, and 0.5 Hz localStorage heartbeat never stack on one frame.
      // When custom test hooks (`deps.hudLayout` / `deps.pedestrians` / `deps.storage`) are supplied in deterministic unit tests,
      // keep running them on the exact frame their period elapses.
      const testHooks = Boolean(deps.hudLayout || deps.pedestrians || deps.storage)
      let ranPeriodic = false
      if (gapMs > 1500) {
        pedTrack.clear()
        pedOverlapStreak.clear()
        lastPedCheckCenter = null
        latestFolk.fill(null)
        lastPedMs = now
      } else if ((!ranPeriodic || testHooks) && now - lastPedMs >= PED_WATCH_MS) {
        lastPedMs = now
        ranPeriodic = true
        checkPedestrians(now)
      }
      if ((!ranPeriodic || testHooks) && now - lastHudMs >= HUD_WATCH_MS) {
        lastHudMs = now
        ranPeriodic = true
        scheduleHudLayout()
      }
      if ((!ranPeriodic || testHooks) && now - lastMemMs >= MEM_WATCH_MS) {
        lastMemMs = now
        ranPeriodic = true
        checkMemory(now, 'periodic')
      }
      if (crashStorage && !pageClosed && !pageHidden && (!ranPeriodic || testHooks) && now - lastHeartbeatMs >= heartbeatIntervalMs) {
        lastHeartbeatMs = now
        ranPeriodic = true
        scheduleBreadcrumb()
      } else if (crashStorage && deps.crashState && !pageClosed && !pageHidden && (!ranPeriodic || testHooks) && now - lastMemoryWatchMs >= CRASH_MEMORY_WATCH_MS) {
        // Between heartbeats, a climb in what the crash box can see is written at once (#707).
        lastMemoryWatchMs = now
        const cs = deps.crashState()
        let bytes = cs.pageWasm + cs.moverWasm + (cs.gpu?.totalBytes ?? 0)
        for (let i = 0; i < cs.makerWasm.length; i++) bytes += cs.makerWasm[i]
        if (bytes - crumbMemoryBytes >= CRASH_MEMORY_JUMP_BYTES) {
          lastHeartbeatMs = now
          writeBreadcrumb(false)
        }
      }
    },

    onPresented(canvas) {
      if (!pendingShots.length) return
      const todo = pendingShots.splice(0)
      for (const req of todo) {
        clearTimeout(req.timer)
        try {
          const sw = canvas.width, sh = canvas.height
          if (sw < 2 || sh < 2) { req.resolve(null); continue }
          // Cap the longest edge (not only width) so tall portrait phones don't copy & encode ~1.6 MP (#155).
          const longest = Math.max(sw, sh)
          const scale = longest > req.maxWidth ? req.maxWidth / longest : 1
          const dw = Math.max(2, Math.round(sw * scale)), dh = Math.max(2, Math.round(sh * scale))
          const out = document.createElement('canvas')
          out.width = dw; out.height = dh
          const ctx = out.getContext('2d')
          if (!ctx) { req.resolve(null); continue }
          ctx.drawImage(canvas, 0, 0, dw, dh)
          // Encode off the rAF critical path as JPEG: every browser encodes it, where iOS Safari has no WebP encoder and
          // falls back to a second, PNG encode (the stall #155 removed). inbox.mjs keeps .jpg as it keeps .webp/.png.
          setTimeout(() => {
            try {
              if (typeof out.toBlob === 'function') {
                out.toBlob((blob) => {
                  if (!blob) { req.resolve(null); return }
                  const reader = new FileReader()
                  reader.onload = () => req.resolve(typeof reader.result === 'string' ? reader.result : null)
                  reader.onerror = () => req.resolve(null)
                  reader.readAsDataURL(blob)
                }, 'image/jpeg', 0.84)
              } else {
                req.resolve(out.toDataURL('image/jpeg', 0.84))
              }
            } catch {
              req.resolve(null)
            }
          }, 0)
        } catch {
          req.resolve(null)
        }
      }
    },

    event(kind, data) {
      if (DELIBERATE_MOVE_EVENTS.has(kind)) noteTeleport({ reason: kind })
      pushEvent(kind, data)
    },

    error(err, source = 'runtime') {
      if (!enabled) return
      const msg = err instanceof Error ? (err.message || err.name) : String(err ?? 'error')
      const stack = err instanceof Error && err.stack ? err.stack.slice(0, 2400) : ''
      const src = String(source || 'runtime').slice(0, 120)
      const pushed = pushAnomaly(
        'runtime_error',
        'critical',
        `${src === 'frame' ? 'Frame error' : 'Runtime error'}: ${msg.slice(0, 140)}`,
        {
          message: msg.slice(0, 500),
          source: src,
          ...(stack ? { stack } : {}),
        },
        playerCell(),
        `runtime_error:${src}:${msg.slice(0, 80)}`,
        5000,
      )
      if (pushed) {
        pushEvent('error', {
          message: msg.slice(0, 300),
          source: src,
          ...(stack ? { stack: stack.slice(0, 360) } : {}),
        })
      }
    },

    deviceLost(info) {
      const reason = String(info?.reason || 'unknown').slice(0, 80)
      const message = String(info?.message || '').slice(0, 300)
      deviceLostInfo = { reason, ...(message ? { message } : {}) }
      dropTabLock()
      if (!enabled) {
        writeBreadcrumb(false)
        return
      }
      pushEvent('device_lost', { reason, ...(message ? { message } : {}) })
      pushAnomaly(
        'gpu_fault',
        'critical',
        `WebGPU device lost (${reason})${message ? `: ${message.slice(0, 100)}` : ''}`,
        { deviceLost: true, reason, message },
        playerCell(),
        `gpu_fault:device_lost:${reason}`,
        0,
      )
      writeBreadcrumb(false)
      if (deps.endpointBase !== null) void self.flush('device_lost', true)
    },

    noteTeleport,

    recordInvisibleHit(at, detail) {
      if (!enabled) return
      invisibleHit++
      const cell: [number, number, number] = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
      pushEvent('invisible_hit', { ...detail, at: cell })
      pushAnomaly(
        'invisible_hit',
        'high',
        `Collision with un-uploaded ${detail.kind} at (${cell.join(', ')})`,
        { ...detail, total: invisibleHit },
        cell,
        `invisible_hit:${detail.kind}`,
        2000,
      )
    },

    recordLateSectorInFrustum(count, at) {
      if (!enabled || count <= 0) return
      lateSectorInFrustum += count
      const cell: [number, number, number] = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
      pushEvent('late_sector_in_frustum', { count, total: lateSectorInFrustum, at: cell })
      pushAnomaly(
        'late_sector_in_frustum',
        'medium',
        `${count} near-frustum L0 sector(s) arrived late (total ${lateSectorInFrustum})`,
        { count, total: lateSectorInFrustum },
        cell,
        'late_sector_in_frustum',
        4000,
      )
    },

    edit(e) {
      if (!enabled) return
      if (e.op === 'strike') {
        blasts++
        pushCrashEvent('blast', { r: e.radius, ...(e.at ? { at: [Math.round(e.at[0]), Math.round(e.at[1]), Math.round(e.at[2])] } : {}) })
      }
      if (e.op === 'reset') {
        resetCount++
        noteTeleport({ reason: 'reset' })
        pedTrack.clear()
        pedOverlapStreak.clear()
        lastPedCheckCenter = null
        checkMemory(performance.now(), 'reset')
        pushCrashEvent('reset')
      }
      const rec: ReplayEdit = { t: nowT(), ...e }
      edits.push(rec)
      if (edits.length > EDITS_MAX) edits.shift()
      pushEvent(`edit:${e.op}`, { at: e.at, radius: e.radius })
    },

    noteUnreplayableEdit(kind) {
      if (!enabled) return
      const key = String(kind || 'other').slice(0, 40)
      unreplayableEdits[key] = (unreplayableEdits[key] ?? 0) + 1
    },

    mark(name, data) {
      pushEvent('marker', { name, ...(data ?? {}) })
    },

    beginHold(reason = 'harness', maxMs = 15_000) {
      const id = nextHoldId++
      const tNow = performance.now()
      const clamped = Math.max(0, Math.min(60_000, Number.isFinite(maxMs) ? maxMs : 15_000))
      activeHolds.set(id, { reason, expiresAt: tNow + clamped })
      holdSpanned = true
      pushEvent('hold:begin', { id, reason })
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
        pushEvent('hold:end', { id })
      }
    },

    hold(ms, reason = 'harness') {
      const clamped = Math.max(0, Math.min(60_000, Number.isFinite(ms) ? ms : 0))
      if (clamped <= 0) return
      const until = performance.now() + clamped
      if (until > holdUntil) holdUntil = until
      holdSpanned = true
      pushEvent('hold:timed', { ms: Math.round(clamped), reason })
    },

    captureCanvas(maxWidth = 960) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const i = pendingShots.findIndex((p) => p.resolve === resolve)
          if (i >= 0) pendingShots.splice(i, 1)
          resolve(null)
        }, 2500)
        pendingShots.push({ maxWidth, resolve, timer })
      })
    },

    async pickAt(pin = null) {
      const base = deps.view()
      let v = base
      const pinned = Boolean(pin && Number.isFinite(pin[0]) && Number.isFinite(pin[1]))
      if (pin && pinned) {
        const vw = typeof innerWidth !== 'undefined' ? innerWidth : 1280
        const vh = typeof innerHeight !== 'undefined' ? innerHeight : 720
        const aspect = vw / Math.max(1, vh)
        const nx = (pin[0] * 2 - 1) * base.tanHalf * aspect
        const ny = (1 - pin[1] * 2) * base.tanHalf
        const fx = base.forward[0] + base.right[0] * nx + base.up[0] * ny
        const fy = base.forward[1] + base.right[1] * nx + base.up[1] * ny
        const fz = base.forward[2] + base.right[2] * nx + base.up[2] * ny
        const len = Math.hypot(fx, fy, fz) || 1
        v = { ...base, forward: [fx / len, fy / len, fz / len] }
      }
      // Read what the last frame drew there, never a fresh draw: a pick draw compiles a pipeline on WebKit's GPU queue,
      // seconds on a phone, and the report froze the page it was reporting on (#707).
      const hit = await deps.march.pickDrawn(pin && pinned ? pin[0] : 0.5, pin && pinned ? pin[1] : 0.5).catch(() => null)
      if (!hit) return null
      const cell: [number, number, number] = [
        Math.floor(v.eye[0] + v.forward[0] * (hit.t + 0.3)),
        Math.floor(v.eye[1] + v.forward[1] * (hit.t + 0.3)),
        Math.floor(v.eye[2] + v.forward[2] * (hit.t + 0.3)),
      ]
      const cars = nearbyVehicles(cell, 200)
      let nearVehicle: PickInfo['nearVehicle']
      let bestD = Infinity
      for (const c of cars) {
        const d = Math.hypot(c.x - cell[0], c.z - cell[2])
        if (d < bestD && d < 120) {
          bestD = d
          nearVehicle = { id: c.id, kind: c.kind, name: c.name, distanceM: r1(d / 10) }
        }
      }
      return {
        distanceM: r1(hit.t / 10),
        cell,
        material: hit.material,
        colour: hit.colour,
        geo: cellToGeo(cell, deps, deps.whereLabel() || undefined),
        ...(nearVehicle ? { nearVehicle } : {}),
      }
    },

    summary() {
      const sorted = [...gaps].sort((a, b) => a - b)
      const p50Gap = sorted.length ? sorted[sorted.length >> 1] : 16.7
      const p95Gap = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 16.7
      return {
        sessionId,
        durationS: r1((performance.now() - startedMs) / 1000),
        frames,
        fpsP50: p50Gap > 0 ? Math.round(1000 / p50Gap) : 0,
        fpsP95: p95Gap > 0 ? Math.round(1000 / p95Gap) : 0,
        worstGapMs: r1(worstGapMs),
        stalls,
        distanceM: r1(distanceCells / 10),
        blasts,
        crashes,
        nearMisses,
        vehiclesDriven: drivenIds.size,
        anomalyCount: totalAnomalyCount,
        anomaliesByKind: { ...lifetimeByKind },
        criticalCount: lifetimeCriticalCount,
        highCount: lifetimeHighCount,
        ...(Object.keys(unreplayableEdits).length ? { unreplayableEdits: { ...unreplayableEdits } } : {}),
        ...(deps.latePipelineCompileCount
          ? { latePipelineCompiles: deps.latePipelineCompileCount() }
          : deps.latePipelineCompiles
            ? { latePipelineCompiles: deps.latePipelineCompiles().length }
            : {}),
        invisibleHit,
        lateSectorInFrustum,
      }
    },

    snapshotSync(options = {}) {
      const p = deps.perf()
      const s = deps.settings()
      const v = deps.view()
      const camYaw = Math.atan2(v.forward[0], -v.forward[2])
      const camPitch = Math.asin(Math.max(-1, Math.min(1, v.forward[1])))
      const voxelAround = options.voxelBox ? sampleVoxelAround(playerCell()) : null
      const env = deps.env()
      const gpu = reportGpuOf(env)
      const allTags = new Set<string>(tags)
      if (Array.isArray(options.tags)) {
        for (const t of options.tags) {
          const clean = String(t ?? '').trim().slice(0, 64)
          if (clean) allTags.add(clean)
        }
      }
      return {
        version: 1,
        kind: 'session',
        sessionId,
        startedAt,
        capturedAt: new Date().toISOString(),
        reason: options.reason ?? 'snapshot',
        ...(allTags.size ? { tags: [...allTags] } : {}),
        meta: {
          url: typeof location !== 'undefined' ? location.href : '',
          pathname: typeof location !== 'undefined' ? location.pathname : '',
          search: typeof location !== 'undefined' ? location.search : '',
          build: deps.build,
          release: releaseSha,
          frame: deps.bay ? FRAME : null,
          bay: deps.bay,
          localRealm: deps.localRealm,
          viewport: [typeof innerWidth !== 'undefined' ? innerWidth : 0, typeof innerHeight !== 'undefined' ? innerHeight : 0],
          dpr: typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : 1,
          env,
          settings: {
            hour: s.hour,
            rain: r2(s.rain),
            fog: r2(s.fog),
            graphics: s.graphics,
            scale: r2(p.scale),
            fov: r1(deps.fov()),
            hud: s.hud,
          },
          camera: [r2(v.eye[0] / 10), r2(v.eye[1] / 10), r2(v.eye[2] / 10), r3(camYaw), r3(camPitch), r1(deps.fov())],
          ...(gpu ? { gpu } : {}),
          governor: governorOf(deps.governor?.()),
          targetFps: r1(targetFpsOf(p.targetFps)),
          resolution: resolutionOf(deps.resolution?.()),
          ...(deps.gpuPassMs ? { gpuPassMs: deps.gpuPassMs() } : {}),
          ...(deps.latePipelineCompiles ? { latePipelineCompiles: deps.latePipelineCompiles() } : {}),
          ...(deps.latePipelineCompileCount ? { latePipelineCompileCount: deps.latePipelineCompileCount() } : {}),
        },
        summary: self.summary(),
        pick: options.pick ?? null,
        voxelAround,
        keyframes: [...keyframes],
        events: [...events],
        edits: [...edits],
        anomalies: recoveredCrashAnomaly && !anomalies.includes(recoveredCrashAnomaly) ? [recoveredCrashAnomaly, ...anomalies] : [...anomalies],
        ...(recoveredCrash ? { previousCrash: recoveredCrash } : {}),
        ...(deps.diagnostics ? { diagnostics: deps.diagnostics() } : {}),
      }
    },

    async snapshot(options = {}) {
      const pick = options.pick ? await self.pickAt(options.pin ?? null) : null
      return self.snapshotSync({ reason: options.reason, pick, voxelBox: options.voxelBox, tags: options.tags })
    },

    async submitFeedback(payload, explicitEndpoint) {
      pushEvent('feedback', { message: payload.feedback.message.slice(0, 140), category: payload.feedback.category })
      const endpoint = explicitEndpoint ?? resolvedFeedbackEndpoint
      if (!endpoint) return { sent: false, error: 'no feedback endpoint configured' }
      const { record } = await encodeFeedbackUpload(payload, endpoint)
      const res = await sendQueuedRecord(record)
      if (res.sent) {
        if (fbQueue) void self.flushFeedbackQueue()
        return { sent: true, id: res.id }
      }
      if (!res.permanent && fbQueue) {
        const queued = await fbQueue.enqueue(record)
        if (queued) {
          return { sent: false, queued: true, queueId: record.queueId, error: res.error }
        }
      }
      return { sent: false, error: res.error }
    },

    async flushFeedbackQueue() {
      if (!fbQueue) return { sent: 0, remaining: 0 }
      return fbQueue.flush(sendQueuedRecord)
    },

    async pendingFeedbackCount() {
      if (!fbQueue) return 0
      return fbQueue.count()
    },

    async report(message, options = {}) {
      const wantShot = options.screenshot !== false
      const [trace, shot] = await Promise.all([
        self.snapshot({ reason: 'feedback', pick: true, pin: options.pin ?? null, voxelBox: true }),
        wantShot ? self.captureCanvas(960) : Promise.resolve(null),
      ])
      const payload: FeedbackPayload = {
        ...trace,
        kind: 'feedback',
        feedback: {
          message: String(message ?? '').trim().slice(0, 2000),
          ...(options.category ? { category: options.category } : {}),
          ...(options.pin ? { pin: [r3(options.pin[0]), r3(options.pin[1])] } : {}),
        },
        screenshot: shot,
      }
      if (options.submit === false) return { payload, sent: false }
      const res = await self.submitFeedback(payload, options.endpoint)
      return { payload, ...res }
    },

    async flush(reason = 'manual', beacon = false) {
      if (deps.endpointBase === null) return false
      const trace = await self.snapshot({ reason, pick: false, voxelBox: false })
      const url = `${deps.endpointBase}/api/session`
      // Browser sendBeacon / keepalive has a strict 64 KiB UTF-8 byte cap: measure bytes & trim stacks/details (#395).
      const fitted = beacon ? fitBeaconPayload(trace, 60_000) : { body: JSON.stringify(trace), bytes: 0, trimmed: false }
      const body = fitted.body
      if (beacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          const ok = navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
          if (ok) {
            lastFlushedFrames = frames
          } else {
            pushEvent('beacon_dropped', { reason, bytes: fitted.bytes, trimmed: fitted.trimmed })
          }
          return ok
        } catch {
          pushEvent('beacon_dropped', { reason, bytes: fitted.bytes, trimmed: fitted.trimmed })
          return false
        }
      }
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, ...(beacon ? { keepalive: true } : {}) })
        if (res.ok) lastFlushedFrames = frames
        return res.ok
      } catch {
        return false
      }
    },

    clear() {
      keyframes.length = 0
      events.length = 0
      edits.length = 0
      anomalies.length = 0
      recoveredCrashAnomaly = null
      firstCriticalAnomaly = null
      totalAnomalyCount = 0
      lifetimeCriticalCount = 0
      lifetimeHighCount = 0
      for (const k of Object.keys(lifetimeByKind)) delete lifetimeByKind[k]
      for (const k of Object.keys(unreplayableEdits)) delete unreplayableEdits[k]
      gaps.length = 0
      lowHead = 0
      lowCount = 0
      lowJudgedAt = -Infinity
      cooldowns.clear()
      overlapStreak.clear()
      pedTrack.clear()
      pedOverlapStreak.clear()
      lastPedCheckCenter = null
      heapSamples.length = 0
      resetHeaps.length = 0
      nativeSamples.length = 0
      resetNative.length = 0
      resetCount = 0
      frames = 0
      stalls = 0
      worstGapMs = 0
      distanceCells = 0
      lastDistAt = null
      blasts = 0
      crashes = 0
      nearMisses = 0
      invisibleHit = 0
      lateSectorInFrustum = 0
      drivenIds.clear()
      stuck.origin = null
      stuck.elapsed = 0
      worldSinceWatch = 0
      moverWasOverdue = false
      solidElapsed = 0
      flippedElapsed = 0
      lastRidePos = null
      pendingPlaces.clear()
      untargetedTeleportUntil = -Infinity
      inputLockupPose = null
      inputLockupElapsed = 0
      stuckThumbAt = null
      stuckThumbElapsed = 0
      blurHeldElapsed = 0
      lastFastMs = -Infinity
      lastHudMs = -Infinity
      lastPedMs = -Infinity
      lastMemMs = -Infinity
      activeHolds.clear()
      holdUntil = 0
      holdSpanned = false
      lastHoldEndedAt = -Infinity
    },
  }

  // On boot: hold a per-session Web Lock (released immediately by the browser on tab crash/close) so a second live
  // tab never falsely reports the first live tab's breadcrumb as `unclean_exit`, while real crashes and background
  // jetsam kills (`hidden: true`, `clean: false`) still recover immediately (#255, #395).
  if (crashStorage) {
    acquireTabLock()

    const applyCrashRecovery = (prior: { crumb: CrashBreadcrumb; ageMs: number }) => {
      const { crumb, ageMs } = prior
      recoveredCrash = crumb
      const gpuMb = crumb.memory?.gpu ? Math.round(crumb.memory.gpu.totalBytes / 1048576) : null
      const wasmMb = crumb.memory ? Math.round(crumb.memory.totalWasm / 1048576) : null
      const lastEv = crumb.events?.length ? crumb.events[crumb.events.length - 1]?.kind : null
      const bits: string[] = []
      if (crumb.lost) bits.push(`device lost: ${crumb.lost.reason}`)
      if (crumb.hidden) bits.push('while hidden')
      if (crumb.street) bits.push(crumb.street)
      if (crumb.ui?.settings) bits.push('settings open')
      if (gpuMb !== null && gpuMb > 0) bits.push(`GPU ${gpuMb} MB`)
      if (wasmMb !== null && wasmMb > 0) bits.push(`WASM ${wasmMb} MB`)
      if (lastEv) bits.push(`last: ${lastEv}`)
      const summary = `Previous session (${crumb.sessionId}) ended unexpectedly after ${crumb.uptimeS}s in ${crumb.mode} mode${bits.length ? ` (${bits.join(', ')})` : ''}`
      const where = Array.isArray(crumb.cell) && crumb.cell.length === 3 ? cellToGeo(crumb.cell, deps, crumb.street || undefined) : undefined
      const anomaly: Anomaly = {
        id: `a-${++anomalySeq}-0`,
        t: 0,
        at: new Date().toISOString(),
        kind: 'unclean_exit',
        severity: 'critical',
        summary,
        ...(where ? { where } : {}),
        detail: {
          previousSessionId: crumb.sessionId,
          ageMs,
          ...(crumb.hidden ? { hidden: true } : {}),
          ...(crumb.lost ? { lost: crumb.lost } : {}),
          breadcrumb: crumb,
        },
      }
      recoveredCrashAnomaly = anomaly
      totalAnomalyCount++
      lifetimeByKind.unclean_exit = (lifetimeByKind.unclean_exit ?? 0) + 1
      lifetimeCriticalCount++
      if (!firstCriticalAnomaly) firstCriticalAnomaly = anomaly
      anomalies.push(anomaly)
      pushEvent('unclean_exit', { previousSessionId: crumb.sessionId, uptimeS: crumb.uptimeS, lastEvent: lastEv, ...(crumb.hidden ? { hidden: true } : {}) })
    }

    const flushRecovery = () => {
      if (!recoveredCrash) return
      const crumb = recoveredCrash
      if (deps.endpointBase !== null) {
        void Promise.race([releaseReady, new Promise<void>((r) => setTimeout(r, 400))])
          .then(() => self.flush('unclean_exit', false))
          .then(
            (reported) => { try { deps.onUncleanExit?.({ breadcrumb: crumb, reported }) } catch { /* ignore */ } },
            () => { try { deps.onUncleanExit?.({ breadcrumb: crumb, reported: false }) } catch { /* ignore */ } },
          )
      } else {
        queueMicrotask(() => { try { deps.onUncleanExit?.({ breadcrumb: crumb, reported: false }) } catch { /* ignore */ } })
      }
    }

    const prior = readPreviousBreadcrumb()
    if (prior && tabLocks && typeof tabLocks.query === 'function') {
      const priorLock = `vw.tab.${prior.crumb.sessionId}`
      void tabLocks.query().then((state) => {
        const stillAlive = Boolean(state?.held?.some((l) => l.name === priorLock))
        if (!stillAlive) applyCrashRecovery(prior)
        lastHeartbeatMs = performance.now()
        writeBreadcrumb(false)
        flushRecovery()
      }, () => {
        applyCrashRecovery(prior)
        lastHeartbeatMs = performance.now()
        writeBreadcrumb(false)
        flushRecovery()
      })
    } else {
      if (prior) applyCrashRecovery(prior)
      // Overwrite storage immediately with the new session's initial heartbeat so a recovered crash is never reported twice.
      lastHeartbeatMs = performance.now()
      writeBreadcrumb(false)
      flushRecovery()
    }
  }

  return self
}
