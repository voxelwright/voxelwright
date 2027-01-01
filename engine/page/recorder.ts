// Black-box gameplay flight recorder & passive anomaly detector (#64, #1686).
// Keeps a bounded in-memory ring buffer (~30 s of 5 Hz keyframes, ~300 discrete events, ~100 replayable edits,
// and deduplicated anomalies) with zero network traffic during play. Composes independently disposable probes
// under `engine/page/recorder/` by hook ownership (runtime, timing, HUD, vehicle, pedestrian, memory, recovery).
import type { GpuPassBreakdown } from './gpu-frame-cost.ts'
import type { LatePipelineCompileEvent, PipelineRegistrySnapshot } from './pipeline-registry.ts'
import type { Input } from './input.ts'
import type { Living } from './living.ts'
import type { Marcher, View } from './march.ts'
import type { Me } from './person.ts'
import type { NearCarFact, Street } from './street-api.ts'
import { FRAME } from './bay.ts'
import type { CoreBuild } from './core-meta.ts'
import {
  buildFeedbackFormData,
  createFeedbackQueue,
  encodeFeedbackUpload,
  type FeedbackQueue,
  type QueuedFeedbackRecord,
} from './feedback-queue.ts'
import {
  DELIBERATE_MOVE_EVENTS,
  MAT_WATER,
  MOVE_KEYS,
  TRACKED_KEYS,
  cellToGeo,
  isSolidMat,
  r1,
  r2,
  r3,
  strOf,
  type EventTargetLike,
  type RecorderProbe,
} from './recorder/shared.ts'
import {
  createRuntimeProbe,
  formatConsoleArg,
  type ConsoleErrorTarget,
  type RuntimeProbe,
} from './recorder/runtime-probe.ts'
import {
  createTimingProbe,
  targetFpsOf,
  type ColdDrawGap,
  type TimingProbe,
  type TimingSample,
} from './recorder/timing-probe.ts'
import {
  auditHudLayout,
  createHudProbe,
  effectiveHudViewport,
  type HudProbe,
} from './recorder/hud-probe.ts'
import {
  VEHICLE_CONTROLS,
  VEHICLE_OBSTRUCTION_QUEUE_CEILING_S,
  VEHICLE_STUCK_THRESHOLD_S,
  createVehicleProbe,
  isExplosionJump,
  isLivingVehicle,
  isVehicleStuckAnomaly,
  obbPenetration,
  type VehicleProbe,
} from './recorder/vehicle-probe.ts'
import {
  createPedestrianProbe,
  detectPedestrianGlitches,
  type PedGlitchFinding,
  type PedTrackEntry,
  type PedestrianProbe,
} from './recorder/pedestrian-probe.ts'
import {
  createMemoryProbe,
  type MemoryProbe,
} from './recorder/memory-probe.ts'
import { noteWasmGrowth, observeLongTasks, type FrameTimeline } from './stall-blame.ts'
import {
  CRASH_EVENTS_MAX,
  CRASH_MAX_AGE_MS,
  CRASH_MEMORY_JUMP_BYTES,
  CRASH_MEMORY_WATCH_MS,
  NOTABLE_CRASH_EVENTS,
  createRecoveryProbe,
  fitBeaconPayload,
  type DocumentLike,
  type RecoveryProbe,
} from './recorder/recovery-probe.ts'

export {
  VEHICLE_STUCK_THRESHOLD_S,
  VEHICLE_OBSTRUCTION_QUEUE_CEILING_S,
  VEHICLE_CONTROLS,
  isVehicleStuckAnomaly,
  isExplosionJump,
  isLivingVehicle,
  obbPenetration,
  effectiveHudViewport,
  auditHudLayout,
  detectPedestrianGlitches,
  formatConsoleArg,
  targetFpsOf,
  fitBeaconPayload,
  CRASH_EVENTS_MAX,
  CRASH_MAX_AGE_MS,
  CRASH_MEMORY_JUMP_BYTES,
}
export type {
  ColdDrawGap,
  PedTrackEntry,
  PedGlitchFinding,
  RecorderProbe,
  RuntimeProbe,
  TimingProbe,
  TimingSample,
  HudProbe,
  VehicleProbe,
  PedestrianProbe,
  MemoryProbe,
  RecoveryProbe,
}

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
  | 'paged_stall'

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
  behindLoader: boolean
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
  gpuIntervalMs?: number | null
  inFlightAtDismiss?: number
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
  /** Every compile asked for or started in play after `loaderDismissed` (including idle/failed/pending, #1658/#1736). */
  playCompilesStarted?: number
  /** Play compiles still pending at snapshot time (omitted when 0). */
  playCompilesPending?: number
  /** In-play `cold_draw` events observed (omitted when 0, #1658/#1924). */
  coldDraws?: number
  /** Max active frame gap across the 1-2 frames following any in-play `cold_draw` (omitted when 0). */
  worstColdDrawGapMs?: number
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
  /** Paged brick worker `WebAssembly.Memory.buffer.byteLength` (#2114). */
  pagedWasm?: number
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
  behindLoader?: boolean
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
  /** Epoch ms when the tab transitioned to hidden, so recovery can report how long it was backgrounded (#1733). */
  hiddenAt?: number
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
  /** True while a scale is pinned (`?scale=`, a saved or manual scale, Dynamic Resolution off): the governor then holds `scale` and `floor` equals it (#1879). */
  pinned?: boolean
  /** Why it is pinned (`PinReason`, res-governor.ts), null when it is not. */
  pinnedReason?: string | null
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
    /** The core.wasm the page loads: compiler, optimiser, size and hash (core-meta.ts). Null when it cannot be had. */
    coreBuild?: CoreBuild | null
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
    /** Relative to the recorder start like anomaly.t. Null while the loader is up. */
    loaderDismissedAtMs?: number | null
    inFlightAtDismiss?: number
    completedAfterDismiss?: number
    completedAfterDismissLabels?: readonly string[]
    /** Every compile asked for or started in play after `loaderDismissed` (including idle/failed/pending, #1658/#1736). */
    playCompilesStarted?: number
    /** Play compiles still pending at snapshot time (omitted when 0). */
    playCompilesPending?: number
    /** Labels of play compiles started after `loaderDismissed` (omitted when empty). */
    playCompileLabels?: readonly string[]
    /** Max active frame gap across the 1-2 frames immediately following each `cold_draw` event (#1658/#1924). */
    coldDrawGaps?: readonly ColdDrawGap[]
    /** Cars within 30 m of the eye, nearest first: model name, whole metres and what drew each (#1679). No coordinates. */
    nearCars?: NearCarFact[]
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
    /** The paged world worker's state: turn in flight, queues, unanswered writes, faults (#1658/#1924). */
    paged?: Record<string, unknown> | null
  }
}

export interface FeedbackPayload extends SessionTrace {
  kind: 'feedback'
  feedback: {
    message: string
    category?: string
    pin?: [number, number] | null
    urgent?: boolean
  }
  screenshot?: string | null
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

/** Optional host targets injected for deterministic probe lifecycle testing (#1686). */
export interface RecorderProbeTargets {
  console?: ConsoleErrorTarget | null
  window?: EventTargetLike | null
  document?: DocumentLike | null
  getFolkFrom?: () => ((viewArg: unknown, secArg: unknown) => readonly PedestrianSnap[])[] | undefined
}

export interface RecorderDeps {
  projectCell?(x: number, z: number): Partial<GeoRef>
  build: string
  localRealm: string | null
  bay: boolean
  env: () => Record<string, unknown>
  release: () => Promise<string | null>
  /** `loadCoreBuild` (core-meta.ts), asked once. */
  coreBuild?: () => Promise<CoreBuild | null>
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
  /** Optional probe for the live release SHA when a release tile returns 404 (defaults to `/current.json`, #2264). */
  liveRelease?: () => Promise<string | null>
  /** `targetFps`: frames a second the pacer aims at (absent or 0: every refresh, judged against 60). */
  perf: () => { frameMs: number; gpuMs: number; totalGpuMs?: number; cpuMs: number; targetFps?: number; rawCpuMs?: number; laps?: Readonly<Record<string, number>>; workCpuMs?: number; presentWaitMs?: number; scale: number; bodies: number; loose: number; burning: number; resting: boolean; paused: boolean; mapOpen: boolean; firstStill: boolean; /** Simulation seconds dropped by the world_dt cap during this frame, when supplied (#2268). */ droppedSeconds?: number; /** Bodies asleep with nothing under them, as the mover's core last counted them (#370). */ asleepUnsupported?: { count: number; id: number; at: readonly [number, number, number]; unjudged?: number } | null }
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
  pipelineRegistry?: () => PipelineRegistrySnapshot
  /** The page's wasm memory, bytes: a frame it grows in is noted as busy, for `frame_stall` to blame (#1736). */
  pageWasmBytes?: () => number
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
    pagedWasm?: number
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
  /** Optional probe host targets for isolated unit tests (#1686). */
  probeTargets?: RecorderProbeTargets
  /** Set `false` to construct the recorder detached and attach manually via `recorder.attach()` (#1686). */
  autoAttach?: boolean
}

/** What the page's thread did from `fromMs` to `toMs` (`performance.now()` times), by name, in unrounded ms (`readTimelines`). */
export interface RecorderTimelines {
  readonly fromMs: number
  readonly toMs: number
  readonly laps: Record<string, number>
  readonly steerParts: Record<string, number>
  readonly drawParts: Record<string, number>
  readonly overlayParts: Record<string, number>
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
  /** Whether the recorder's probes are currently attached to host hooks (#1686). */
  readonly attached: boolean
  /** Independently disposable probe handles owned by this recorder (#1686). */
  readonly probes: Readonly<{
    runtime: RuntimeProbe
    timing: TimingProbe
    hud: HudProbe
    vehicle: VehicleProbe
    pedestrian: PedestrianProbe
    memory: MemoryProbe
    recovery: RecoveryProbe
  }>
  enabled: boolean
  /** Attaches all probes atomically (rolls back any partial install on failure; idempotent when attached, #1686). */
  attach(): void
  /** Disposes all probes, restores original hooks, removes listeners/DOM probes, cancels timers, and releases locks (#1686). */
  dispose(): void
  /** Adds a session-level tag (such as `fault-injection`) carried into snapshots and inbox flushes. */
  tag(name: string): void
  /** Called once per animation frame in main.ts. */
  frame(dt: number, gapMs: number, now: number, rawPerf?: TimingSample): void
  /**
   * Reads, without changing them, the frame timelines last given to `frame()`, clipped to `fromMs..toMs` (`performance.now()`
   * times). Null when a time is not finite or no timeline was given; empty maps when `toMs <= fromMs`. Each timeline keeps
   * its last 128 spans, so a long window holds only its newest frames, and the parts are kept only for long laps.
   */
  readTimelines(fromMs: number, toMs: number): RecorderTimelines | null
  /** Called immediately after `device.queue.submit()` inside main.ts's frame loop so canvas captures are never blank. */
  onPresented(canvas: HTMLCanvasElement): void
  /** Records a discrete gameplay/system event into the rolling log. */
  event(kind: string, data?: Record<string, unknown>): void
  /** Records a caught runtime/frame error with its stack into the trace as a critical `runtime_error` anomaly (#392). */
  error(err: unknown, source?: string): void
  /** Records WebGPU device loss as a critical `gpu_fault` anomaly, persists `lost` on the breadcrumb, and flushes (#392). */
  deviceLost(info: { reason: string; message?: string }): void
  /** Clears device-lost state after WebGPU device recovery, re-acquires the tab lock, and writes an active breadcrumb (#1686). */
  deviceRecovered(info?: { reason?: string; attempt?: number }): void
  /** Records a replayable world edit/action (blast, cut, ignite, shoot, place, set, reset). */
  edit(edit: Omit<ReplayEdit, 't'>): void
  /** Counts a world edit that `replayEdit` cannot reconstruct (`lay`, `carveCells`, `echo`, #393). */
  noteUnreplayableEdit(kind: string): void
  /** Records a structured checkpoint/annotation (used by automated & AI playtesters). */
  mark(name: string, data?: Record<string, unknown>): void
  /** Records a collision against an un-uploaded pole, L0 sector, or predicted opening (`invisibleHit`, #1613, #1765). */
  recordInvisibleHit(at: readonly [number, number, number], detail: { kind: 'pole' | 'sector' | 'predicted_opening'; speed?: number; tile?: string }): void
  /** Records near-frustum L0 columns encountered un-uploaded after `seen.near` (`lateSectorInFrustum`, #1613). */
  recordLateSectorInFrustum(count: number, at: readonly [number, number, number]): void
  /** Records the paged world stalling on a write, opening again after losing its worker, or halting (#1658/#1924). */
  recordPaged(event: { kind: 'stalled' | 'reopened' | 'halted'; reason: string; recovered: number; health?: object }): void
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
  submitFeedback(payload: FeedbackPayload, endpoint?: string): Promise<{ sent: boolean; queued?: boolean; queueId?: string; id?: string; urgent?: boolean; error?: string }>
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

/** The report's near-car record (#1679); omitted when there is no street, and never fatal to a report. */
function nearCarsOf(street: Street | null, eye: readonly number[]): { nearCars?: NearCarFact[] } {
  if (!street?.nearCars) return {}
  try { return { nearCars: street.nearCars(eye) } } catch { return {} }
}

const canRead = (timeline: FrameTimeline | undefined): timeline is FrameTimeline => typeof timeline?.read === 'function'

/** One timeline's spans as a map of its own, `{}` when there is none. Only finite times under plain names are kept. */
function readSpans(timeline: FrameTimeline | undefined, fromMs: number, toMs: number): Record<string, number> {
  const out: Record<string, number> = {}
  if (!canRead(timeline)) return out
  for (const [name, ms] of Object.entries(timeline.read(fromMs, toMs) ?? {})) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue
    if (Number.isFinite(ms)) out[name] = ms
  }
  return out
}

const KEYFRAME_MS = 200 // 5 Hz
const FAST_WATCH_MS = 100 // 10 Hz fast vehicle overlap / tunneling / solid check
const PED_WATCH_MS = 1000 // 1 Hz passive pedestrian glitch check
const HUD_WATCH_MS = 2000 // 0.5 Hz passive HUD overlap & safe-area check
const MEM_WATCH_MS = 5000 // 0.2 Hz passive JS heap growth / pressure check
export const CRASH_STORAGE_KEY = 'vw.crashbox.v1'
export const CRASH_HEARTBEAT_MS = 2000 // 0.5 Hz crash black-box heartbeat (#255)
const KEYFRAMES_MAX = 150 // 30 seconds at 5 Hz
const EVENTS_MAX = 300
const EDITS_MAX = 100
const ANOMALIES_MAX = 120
const FRAME_STALL_ANOMALIES_MAX = 40
const STUCK_SECONDS = 2.5
const STUCK_CELLS = 3.5 // 0.35 m
const STALL_MS = 150

/** Where someone holding a move began to go nowhere, and for how long (seconds of the world's own time). */
export type StuckClock = { origin: [number, number] | null; elapsed: number }

/**
 * One look at someone holding a move (#304, cluster c8e58faf9b): `seconds` is how much of the world's time went by
 * since the last look, not the wall's.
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
const MOVER_STEP_GRACE_MS = 200
const STUCK_THUMB_S = 10.0
const BLUR_HELD_S = 2.0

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
  g ? { role: String(g.role).slice(0, 24), scale: r2(g.scale), floor: r2(g.floor), shed: g.shed,
    ...(typeof g.pinned === 'boolean' ? { pinned: g.pinned } : {}),
    ...(g.pinnedReason !== undefined ? { pinnedReason: g.pinnedReason === null ? null : String(g.pinnedReason).slice(0, 24) } : {}) } : null

const resolutionOf = (r: ResolutionFacts | null | undefined): ResolutionFacts | null =>
  r ? { setup: String(r.setup).slice(0, 24), auto: Boolean(r.auto), autoDetected: Boolean(r.autoDetected), detected: String(r.detected).slice(0, 24), fixed: Boolean(r.fixed) } : null

export function createRecorder(deps: RecorderDeps): Recorder {
  const sessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const startedEpochMs = Date.now()
  const startedAt = new Date(startedEpochMs).toISOString()
  const startedMs = performance.now()

  let enabled = true
  /** The sample last given to `frame()`, held only so that `readTimelines` can read its timelines. */
  let lastRawPerf: TimingSample | null = null
  let attached = false
  let bootRecoveryRan = false
  let releaseSha: string | null = null
  let coreBuild: CoreBuild | null = null
  // Each asked once. A boot-recovery report waits a short while for both.
  const releaseReady = Promise.all([
    Promise.resolve(deps.release()).then((r) => { releaseSha = r }, () => {}),
    Promise.resolve(deps.coreBuild?.()).then((c) => { coreBuild = c ?? null }, () => {}),
  ]).then(() => {})

  const keyframes: Keyframe[] = []
  const events: TraceEvent[] = []
  const edits: ReplayEdit[] = []
  const anomalies: Anomaly[] = []
  const cooldowns = new Map<string, number>()
  const tags = new Set<string>()
  let anomalySeq = 0
  if (typeof location !== 'undefined') {
    try {
      const qs = new URLSearchParams(location.search)
      if (qs.get('fault-injection') === '1' || qs.get('faultInjection') === '1') tags.add('fault-injection')
    } catch { /* ignore invalid location.search */ }
  }

  let recoveredCrashAnomaly: Anomaly | null = null
  let firstCriticalAnomaly: Anomaly | null = null
  let totalAnomalyCount = 0
  const lifetimeByKind: Record<string, number> = {}
  const unreplayableEdits: Record<string, number> = {}
  let lifetimeCriticalCount = 0
  let lifetimeHighCount = 0

  let lastFlushedFrames = -1000
  // Unboxed Float64Array slots for hot per-frame numeric state (zero V8 HeapNumber boxing on frame()!).
  // [0] distanceCells, [1] lastDistX, [2] lastDistZ, [3] worldSinceWatch, [4] clockNow
  const hotNum = new Float64Array([0, NaN, NaN, 0, 0])
  let blasts = 0
  let invisibleHit = 0
  let lateSectorInFrustum = 0

  let seenGpuFaults = 0
  let seenMoversLost = 0
  let seenMakersLost = 0
  let seenShadowsLost = 0
  let seenSmoothersLost = 0
  let seenTileFails = 0
  let seenPoolFull = 0
  const RELEASE_GONE_PROBE_COOLDOWN_MS = 30_000
  let releaseGoneLive: string | null = null
  let releaseGoneProbe: Promise<void> | null = null
  let releaseGoneCooldownUntil = -Infinity
  const RELEASE_404_RE = /(?:^|\/)releases\/([A-Za-z0-9._-]+)\/[^:]+:\s*404$/
  const probeLiveRelease = async (): Promise<string | null> => {
    if (deps.liveRelease) return deps.liveRelease()
    if (typeof fetch !== 'function' || typeof location === 'undefined') return null
    try {
      const res = await fetch('/current.json', { cache: 'no-store' })
      if (!res.ok) return null
      const data = await res.json() as { release?: unknown }
      return typeof data?.release === 'string' && data.release ? data.release : null
    } catch { return null }
  }

  let lastKeyMs = -Infinity
  let lastFastMs = -Infinity
  let lastWatchMs = -Infinity
  let lastHudMs = -Infinity
  let lastPedMs = -Infinity
  let lastMemMs = -Infinity

  const stuck: StuckClock = { origin: null, elapsed: 0 }
  let moverWasOverdue = false
  let solidElapsed = 0
  let inputLockupPose: [number, number, number] | null = null
  let inputLockupElapsed = 0
  let stuckThumbAt: [number, number] | null = null
  let stuckThumbElapsed = 0
  let blurHeldElapsed = 0

  const resolvedFeedbackEndpoint =
    deps.feedbackEndpoint !== undefined
      ? deps.feedbackEndpoint
      : (deps.endpointBase !== null ? `${deps.endpointBase}/api/feedback` : null)
  const fbQueue = deps.feedbackQueue === undefined ? createFeedbackQueue() : deps.feedbackQueue

  const pendingShots: { maxWidth: number; resolve: (dataUrl: string | null) => void; timer: ReturnType<typeof setTimeout> }[] = []

  const nowT = () => Math.round(performance.now() - startedMs)

  // Scratch cell for zero-allocation steady-state `frame()` distance tracking.
  const frameCell: [number, number, number] = [0, 0, 0]
  const readPlayerCellInto = (out: [number, number, number]): [number, number, number] => {
    const r = deps.alive.rider
    if (r) { out[0] = r.at[0]; out[1] = r.at[1]; out[2] = r.at[2]; return out }
    const f = deps.me.feet
    if (f) { out[0] = f.at[0]; out[1] = f.at[1]; out[2] = f.at[2]; return out }
    out[0] = deps.pose.x * 10; out[1] = deps.pose.y * 10; out[2] = deps.pose.z * 10
    return out
  }
  const playerCell = (): [number, number, number] => readPlayerCellInto([0, 0, 0])

  const pushEvent = (kind: string, data?: Record<string, unknown>) => {
    if (!enabled) return
    events.push(data ? { t: nowT(), kind, data } : { t: nowT(), kind })
    if (events.length > EVENTS_MAX) events.shift()
    if (NOTABLE_CRASH_EVENTS.has(kind)) recoveryProbe.pushCrashEvent(kind, data)
  }

  const behindLoader = (at: number) => {
    const dismissed = deps.pipelineRegistry?.().loaderDismissedAtMs
    return dismissed === null || (dismissed !== undefined && at < dismissed)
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
    const boot = kind === 'frame_stall' ? detail.behindLoader === true : behindLoader(performance.now())
    // A boot hitch must not suppress the first hitch during play.
    if (boot) cooldownKey = 'boot:' + cooldownKey
    const prev = cooldowns.get(cooldownKey)
    if (prev !== undefined && t - prev < cooldownMs) return false
    let stallDropIdx = -1
    if (kind === 'frame_stall') {
      const scoreStall = (gap: number, hasFirstUse: boolean, isBoot: boolean) =>
        gap + (hasFirstUse ? 500 : 0) + (isBoot ? 0 : 250)
      let stallCount = 0
      let worstDropScore = Infinity
      for (let i = 0; i < anomalies.length; i++) {
        const item = anomalies[i]
        if (item.kind !== 'frame_stall') continue
        stallCount++
        if (item === firstCriticalAnomaly || item === recoveredCrashAnomaly) continue
        const gap = typeof item.detail.gapMs === 'number' ? item.detail.gapMs : 0
        const hasFirstUse = Array.isArray(item.detail.firstUse) && item.detail.firstUse.length > 0
        const score = scoreStall(gap, hasFirstUse, item.behindLoader)
        if (score < worstDropScore) {
          worstDropScore = score
          stallDropIdx = i
        }
      }
      // Never let frame_stall exceed its 40-slot quota or evict non-stall anomalies from a full buffer.
      if (stallCount >= FRAME_STALL_ANOMALIES_MAX || (anomalies.length >= ANOMALIES_MAX && stallCount > 0)) {
        const newGap = typeof detail.gapMs === 'number' ? detail.gapMs : 0
        const newFirstUse = Array.isArray(detail.firstUse) && detail.firstUse.length > 0
        const newScore = scoreStall(newGap, newFirstUse, boot)
        if (!(stallDropIdx >= 0 && newScore > worstDropScore)) {
          cooldowns.set(cooldownKey, t)
          return false
        }
      } else if (anomalies.length >= ANOMALIES_MAX) {
        // Buffer is full of non-stall anomalies: never evict critical/high faults for a medium frame_stall.
        const evictable = anomalies.findIndex((item) =>
          item !== firstCriticalAnomaly && item !== recoveredCrashAnomaly && item.severity !== 'critical' && item.severity !== 'high',
        )
        if (evictable < 0) {
          cooldowns.set(cooldownKey, t)
          return false
        }
        stallDropIdx = evictable
      } else {
        stallDropIdx = -1
      }
    }
    cooldowns.set(cooldownKey, t)
    const street = deps.whereLabel() || undefined
    const a: Anomaly = {
      id: `a-${++anomalySeq}-${t.toString(36)}`,
      behindLoader: boot,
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
    if (stallDropIdx >= 0) anomalies.splice(stallDropIdx, 1)
    anomalies.push(a)
    if (anomalies.length > ANOMALIES_MAX) {
      // Prefer evicting a frame_stall before dropping unrelated anomalies.
      const dropStall = anomalies.findIndex((item) => item.kind === 'frame_stall' && item !== firstCriticalAnomaly && item !== recoveredCrashAnomaly)
      const dropIdx = dropStall >= 0
        ? dropStall
        : anomalies.findIndex((item) => item !== firstCriticalAnomaly && item !== recoveredCrashAnomaly)
      anomalies.splice(dropIdx >= 0 ? dropIdx : 0, 1)
    }
    pushEvent('anomaly', { kind, severity, summary })
    if (kind === 'memory_pressure') recoveryProbe.pushCrashEvent('memory_pressure', { reason: detail.reason, usedMb: detail.usedMb })
    return true
  }

  const sendQueuedRecord = async (rec: QueuedFeedbackRecord): Promise<{ sent: boolean; permanent?: boolean; id?: string; urgent?: boolean; error?: string }> => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { sent: false, error: 'offline' }
    }
    try {
      const res = await fetch(rec.endpoint, { method: 'POST', credentials: 'same-origin', body: buildFeedbackFormData(rec) })
      if (res.ok) {
        const body = await res.json().catch(() => ({})) as { id?: string; urgent?: boolean }
        return { sent: true, id: body.id, ...(body.urgent === true ? { urgent: true } : {}) }
      }
      const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
      return { sent: false, permanent, error: `server answered ${res.status}` }
    } catch (e) {
      return { sent: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  // ── Independently disposable probes by hook ownership (#1686) ──
  const runtimeProbe = createRuntimeProbe({
    isEnabled: () => enabled,
    playerCell,
    pushEvent,
    pushAnomaly,
    consoleTarget: deps.probeTargets?.console,
    windowTarget: deps.probeTargets?.window,
  })

  let wasmBytesWas = 0
  let releaseLongTasks: (() => void) | null = null
  const timingProbe = createTimingProbe({
    behindLoader,
    startedMs,
    settings: deps.settings,
    governor: deps.governor,
    playerCell,
    pushEvent,
    pushAnomaly,
  })

  const hudProbe = createHudProbe({
    perf: deps.perf,
    hudLayout: deps.hudLayout,
    isEnabled: () => enabled,
    isActivePage: () => !recoveryProbe.pageClosed && !recoveryProbe.pageHidden,
    playerCell,
    pushAnomaly,
    windowTarget: deps.probeTargets?.window,
  })

  const vehicleProbe = createVehicleProbe({
    alive: deps.alive,
    street: deps.street,
    groundAt: deps.groundAt,
    tunnelY: deps.tunnelY,
    topAt: deps.topAt,
    worldKind: deps.worldKind,
    playerCell,
    getClockNow: () => hotNum[4],
    onPlayerTeleport: () => {
      stuck.origin = null
      stuck.elapsed = 0
      solidElapsed = 0
      hotNum[1] = NaN
      hotNum[2] = NaN
    },
    onVehicleCrash: () => runtimeProbe.recordCrash(),
    pushEvent,
    pushCrashEvent: (kind, data) => recoveryProbe.pushCrashEvent(kind, data),
    pushAnomaly,
  })

  const pedestrianProbe = createPedestrianProbe({
    perf: deps.perf,
    pedestrians: deps.pedestrians,
    groundAt: deps.groundAt,
    topAt: deps.topAt,
    me: deps.me,
    playerCell,
    getHiddenUntil: () => timingProbe.hiddenUntil,
    pushAnomaly,
    getFolkFrom: deps.probeTargets?.getFolkFrom,
  })

  const memoryProbe = createMemoryProbe({
    memory: deps.memory,
    crashState: deps.crashState,
    memoryBudgetBytes: deps.memoryBudgetBytes,
    playerCell,
    pushAnomaly,
  })

  const recoveryProbe = createRecoveryProbe({
    sessionId,
    startedEpochMs,
    startedMs,
    deps,
    releaseReady,
    getReleaseSha: () => releaseSha,
    isEnabled: () => enabled,
    nowT,
    playerCell,
    readMemorySample: () => memoryProbe.readSample(),
    getBlasts: () => blasts,
    getNearbyCarsCount: () => vehicleProbe.lastNearbyCarsCount,
    getFrames: () => timingProbe.frames,
    getLastFlushedFrames: () => lastFlushedFrames,
    getAnomalyCount: () => anomalies.length,
    hasFeedbackQueue: Boolean(resolvedFeedbackEndpoint && fbQueue),
    flushSession: (reason, beacon) => self.flush(reason, beacon),
    flushFeedbackQueue: () => self.flushFeedbackQueue(),
    onRecordRecoveredAnomaly: (anomaly) => {
      recoveredCrashAnomaly = anomaly
      totalAnomalyCount++
      lifetimeByKind.unclean_exit = (lifetimeByKind.unclean_exit ?? 0) + 1
      if (anomaly.severity === 'critical') {
        lifetimeCriticalCount++
        if (!firstCriticalAnomaly) firstCriticalAnomaly = anomaly
      }
      anomalies.push(anomaly)
    },
    onVisibilityChange: (hidden, pNow) => {
      pedestrianProbe.resetTracking(true)
      timingProbe.suppressHidden(pNow + (hidden ? 2000 : 1500), hidden)
    },
    onPageHideCancelDeferred: () => {
      hudProbe.cancelPending()
    },
    pushEvent,
    pushAnomaly,
    windowTarget: deps.probeTargets?.window,
    documentTarget: deps.probeTargets?.document,
  })

  const probeList: readonly RecorderProbe[] = [
    runtimeProbe,
    timingProbe,
    hudProbe,
    vehicleProbe,
    pedestrianProbe,
    memoryProbe,
    recoveryProbe,
  ]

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

  const checkAnomalies = (dt: number, worldDt = dt, now = hotNum[4]) => {
    const p = deps.perf()
    const stats = deps.worldStats()
    const mend = deps.mended()
    const center = playerCell()

    // 0. Bodies asleep with nothing under them (#370)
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

    // 1. GPU faults (#392)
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

    // 2. Worker crashes / restarts (#392)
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
      const failedRelease = lastError ? RELEASE_404_RE.exec(lastError)?.[1] ?? null : null
      const releaseGone = !!(failedRelease && releaseGoneLive && failedRelease !== releaseGoneLive)
      const pushed = pushAnomaly(
        'tile_load_failure',
        'medium',
        releaseGone
          ? `Tile load failed (${tFails} total, release_gone${lastError ? `: ${lastError.slice(0, 100)}` : ''})`
          : `Tile load failed (${tFails} total${lastError ? `: ${lastError.slice(0, 100)}` : ''})`,
        {
          failed: tFails,
          delta,
          ...(lastError ? { lastError } : {}),
          ...(releaseGone ? { reason: 'release_gone', liveRelease: releaseGoneLive } : {}),
        },
        center,
        releaseGone ? 'tile_load_failure:release_gone' : 'tile_load_failure',
        8000,
      )
      const pushedAnomaly = pushed ? anomalies[anomalies.length - 1] : null
      if (failedRelease && !releaseGoneLive && !releaseGoneProbe && now >= releaseGoneCooldownUntil) {
        const probeStartedAt = now
        releaseGoneProbe = probeLiveRelease().then((live) => {
          if (live && live !== failedRelease && (!releaseSha || live !== releaseSha)) {
            releaseGoneLive = live
            if (pushedAnomaly && pushedAnomaly.kind === 'tile_load_failure') {
              pushedAnomaly.detail.reason = 'release_gone'
              pushedAnomaly.detail.liveRelease = live
              pushedAnomaly.summary = `Tile load failed (${tFails} total, release_gone${lastError ? `: ${lastError.slice(0, 100)}` : ''})`
            } else {
              pushAnomaly(
                'tile_load_failure',
                'medium',
                `Tile load failed (${tFails} total, release_gone${lastError ? `: ${lastError.slice(0, 100)}` : ''})`,
                {
                  failed: tFails,
                  delta,
                  ...(lastError ? { lastError } : {}),
                  reason: 'release_gone',
                  liveRelease: live,
                },
                center,
                'tile_load_failure:release_gone',
                8000,
              )
            }
          } else {
            releaseGoneCooldownUntil = Math.max(probeStartedAt, hotNum[4]) + RELEASE_GONE_PROBE_COOLDOWN_MS
            releaseGoneProbe = null
          }
        }, () => {
          releaseGoneCooldownUntil = Math.max(probeStartedAt, hotNum[4]) + RELEASE_GONE_PROBE_COOLDOWN_MS
          releaseGoneProbe = null
        })
      }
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

    // 8. Player stuck detector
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

    // 9. Input lockup detector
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

    // 10. High-impulse solver impacts from `alive.struck`
    vehicleProbe.sampleStruck()
  }

  const attachAll = () => {
    if (attached) return
    releaseLongTasks ??= observeLongTasks()
    const installed: RecorderProbe[] = []
    try {
      for (let i = 0; i < probeList.length; i++) {
        probeList[i].attach()
        installed.push(probeList[i])
      }
      timingProbe.suppressHidden(0, recoveryProbe.pageHidden)
    } catch (err) {
      for (let i = installed.length - 1; i >= 0; i--) {
        try { installed[i].dispose() } catch { /* rollback remaining probes */ }
      }
      // The shared long-task observer is reference-counted: a failed attach gives its hold back (#1736).
      releaseLongTasks?.()
      releaseLongTasks = null
      attached = false
      throw err
    }
    attached = true
    if (!bootRecoveryRan) {
      bootRecoveryRan = true
      recoveryProbe.runBootRecovery(() => `a-${++anomalySeq}-0`)
    }
  }

  const disposeAll = () => {
    attached = false
    lastRawPerf = null
    releaseLongTasks?.()
    releaseLongTasks = null
    for (let i = probeList.length - 1; i >= 0; i--) {
      try { probeList[i].dispose() } catch { /* dispose remaining probes */ }
    }
    if (pendingShots.length) {
      const todo = pendingShots.splice(0)
      for (const req of todo) {
        clearTimeout(req.timer)
        req.resolve(null)
      }
    }
  }

  const probes = Object.freeze({
    runtime: runtimeProbe,
    timing: timingProbe,
    hud: hudProbe,
    vehicle: vehicleProbe,
    pedestrian: pedestrianProbe,
    memory: memoryProbe,
    recovery: recoveryProbe,
  })

  const self: Recorder = {
    sessionId,
    get endpointBase() { return deps.endpointBase },
    get feedbackEndpoint() { return resolvedFeedbackEndpoint },
    get anomalies() { return anomalies },
    get events() { return events },
    get keyframes() { return keyframes },
    get edits() { return edits },
    get tags() { return [...tags] },
    get recoveredCrash() { return recoveryProbe.recoveredCrash },
    get crashBreadcrumb() { return recoveryProbe.crashBreadcrumb },
    get heartbeats() { return recoveryProbe.heartbeats },
    get attached() { return attached },
    probes,
    get enabled() { return enabled },
    set enabled(v: boolean) {
      enabled = v
      if (!v) hudProbe.cancelPending()
      recoveryProbe.setEnabled(v)
    },

    attach: attachAll,
    dispose: disposeAll,

    tag(name) {
      const clean = String(name ?? '').trim().slice(0, 64)
      if (clean) tags.add(clean)
    },

    frame(dt, gapMs, now, rawPerf) {
      if (!enabled) return
      if (rawPerf !== undefined) lastRawPerf = rawPerf
      hotNum[3] += dt
      const p = deps.perf()
      if (deps.pageWasmBytes) {
        // Grown since the last frame: an observation at this frame's time, not a measured span (its cost is unknown).
        const bytes = deps.pageWasmBytes()
        noteWasmGrowth(wasmBytesWas, bytes, now)
        wasmBytesWas = bytes
      }
      timingProbe.sampleFrame(gapMs, now, p, rawPerf, dt)

      hotNum[4] = now
      vehicleProbe.trackRideTransition()

      // Distance traveled (allocation-free in steady state)
      readPlayerCellInto(frameCell)
      const cx = frameCell[0], cz = frameCell[2]
      if (Number.isFinite(cx) && Number.isFinite(cz)) {
        const prevX = hotNum[1]
        if (prevX === prevX) {
          const dx = cx - prevX
          const dz = cz - hotNum[2]
          const step = Math.hypot(dx, dz)
          if (step < 500) hotNum[0] += step
        }
        hotNum[1] = cx
        hotNum[2] = cz
      }

      // 10 Hz fast vehicle invariants, sharing `cars` on 5 Hz keyframe ticks
      const wantKey = now - lastKeyMs >= KEYFRAME_MS
      const wantFast = now - lastFastMs >= FAST_WATCH_MS
      if (wantKey || wantFast) {
        const cars = vehicleProbe.nearbyVehicles(frameCell, 900)
        if (wantFast) {
          const fastDt = lastFastMs > 0 ? Math.min(0.5, (now - lastFastMs) / 1000) : dt
          lastFastMs = now
          vehicleProbe.checkVehiclesFast(fastDt, cars, now)
        }
        if (wantKey) {
          const watchDt = lastWatchMs > 0 ? Math.min(1, (now - lastWatchMs) / 1000) : dt
          const worldDt = Math.min(watchDt, hotNum[3])
          hotNum[3] = 0
          lastKeyMs = now
          lastWatchMs = now
          const riding = deps.alive.riding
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

          checkAnomalies(watchDt, worldDt, now)
        }
      }

      // Low-frequency passive detectors: at most one per frame in live play; exact cadence under injected test hooks.
      const testHooks = Boolean(deps.hudLayout || deps.pedestrians || deps.storage)
      let ranPeriodic = false
      if (gapMs > 1500) {
        pedestrianProbe.resetTracking(true)
        lastPedMs = now
      } else if ((!ranPeriodic || testHooks) && now - lastPedMs >= PED_WATCH_MS) {
        lastPedMs = now
        ranPeriodic = true
        pedestrianProbe.check(now)
      }
      if ((!ranPeriodic || testHooks) && now - lastHudMs >= HUD_WATCH_MS) {
        lastHudMs = now
        ranPeriodic = true
        hudProbe.scheduleCheck()
      }
      if ((!ranPeriodic || testHooks) && now - lastMemMs >= MEM_WATCH_MS) {
        lastMemMs = now
        ranPeriodic = true
        memoryProbe.checkPeriodic(now)
      }
      if (recoveryProbe.hasStorage && !recoveryProbe.pageClosed && !recoveryProbe.pageHidden && (!ranPeriodic || testHooks) && now - recoveryProbe.lastHeartbeatMs >= recoveryProbe.heartbeatIntervalMs) {
        ranPeriodic = true
        recoveryProbe.onHeartbeatDue(now)
      } else if (recoveryProbe.hasStorage && deps.crashState && !recoveryProbe.pageClosed && !recoveryProbe.pageHidden && (!ranPeriodic || testHooks) && now - recoveryProbe.lastMemoryWatchMs >= CRASH_MEMORY_WATCH_MS) {
        recoveryProbe.checkMemoryJump(now)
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
          const longest = Math.max(sw, sh)
          const scale = longest > req.maxWidth ? req.maxWidth / longest : 1
          const dw = Math.max(2, Math.round(sw * scale)), dh = Math.max(2, Math.round(sh * scale))
          const out = document.createElement('canvas')
          out.width = dw; out.height = dh
          const ctx = out.getContext('2d')
          if (!ctx) { req.resolve(null); continue }
          ctx.drawImage(canvas, 0, 0, dw, dh)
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
      if (DELIBERATE_MOVE_EVENTS.has(kind)) vehicleProbe.noteTeleport({ reason: kind })
      if (enabled && kind === 'cold_draw') {
        const label = typeof data?.pipeline === 'string'
          ? data.pipeline
          : typeof data?.n === 'number'
            ? `march-shade #${data.n}`
            : 'unknown'
        timingProbe.noteColdDraw(label, performance.now(), nowT())
      }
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
      recoveryProbe.onDeviceLost(info)
    },

    deviceRecovered(info) {
      recoveryProbe.onDeviceRecovered(info)
    },

    noteTeleport(info) {
      vehicleProbe.noteTeleport(info)
    },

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

    recordPaged(e) {
      if (!enabled) return
      const detail: Record<string, unknown> = { kind: e.kind, reason: e.reason.slice(0, 400), recovered: e.recovered, ...(e.health ? { health: e.health } : {}) }
      pushEvent('paged', { kind: e.kind, reason: e.reason.slice(0, 180), recovered: e.recovered })
      const summary = e.kind === 'stalled'
        ? `Paged world stalled: ${e.reason.slice(0, 120)}`
        : e.kind === 'reopened'
          ? `Paged world opened again (${e.recovered}): ${e.reason.slice(0, 110)}`
          : `Paged world halted: ${e.reason.slice(0, 120)}`
      pushAnomaly('paged_stall', e.kind === 'halted' ? 'critical' : 'high', summary, detail, playerCell(), `paged_stall:${e.kind}`, 4000)
    },

    edit(e) {
      if (!enabled) return
      if (e.op === 'strike') {
        blasts++
        recoveryProbe.pushCrashEvent('blast', { r: e.radius, ...(e.at ? { at: [Math.round(e.at[0]), Math.round(e.at[1]), Math.round(e.at[2])] } : {}) })
      }
      if (e.op === 'reset') {
        vehicleProbe.noteTeleport({ reason: 'reset' })
        pedestrianProbe.resetTracking(false)
        memoryProbe.recordReset(performance.now())
        recoveryProbe.pushCrashEvent('reset')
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
      return timingProbe.beginHold(reason, maxMs)
    },

    endHold(id) {
      timingProbe.endHold(id)
    },

    hold(ms, reason = 'harness') {
      timingProbe.hold(ms, reason)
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
      const hit = await deps.march.pickDrawn(pin && pinned ? pin[0] : 0.5, pin && pinned ? pin[1] : 0.5).catch(() => null)
      if (!hit) return null
      const cell: [number, number, number] = [
        Math.floor(v.eye[0] + v.forward[0] * (hit.t + 0.3)),
        Math.floor(v.eye[1] + v.forward[1] * (hit.t + 0.3)),
        Math.floor(v.eye[2] + v.forward[2] * (hit.t + 0.3)),
      ]
      const cars = vehicleProbe.nearbyVehicles(cell, 200)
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
      const t = timingProbe.summaryTiming()
      const registry = deps.pipelineRegistry?.()
      return {
        sessionId,
        durationS: r1((performance.now() - startedMs) / 1000),
        frames: t.frames,
        fpsP50: t.fpsP50,
        fpsP95: t.fpsP95,
        worstGapMs: t.worstGapMs,
        stalls: t.stalls,
        gpuIntervalMs: t.gpuIntervalMs,
        ...(registry ? {
          inFlightAtDismiss: registry.inFlightAtDismiss,
          playCompilesStarted: registry.playCompilesStarted,
          ...(registry.playCompilesPending > 0 ? { playCompilesPending: registry.playCompilesPending } : {}),
        } : {}),
        ...(t.coldDraws > 0 ? { coldDraws: t.coldDraws, worstColdDrawGapMs: t.worstColdDrawGapMs } : {}),
        distanceM: r1(hotNum[0] / 10),
        blasts,
        crashes: runtimeProbe.crashes,
        nearMisses: runtimeProbe.nearMisses,
        vehiclesDriven: vehicleProbe.drivenCount,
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
      const registry = deps.pipelineRegistry?.()
      const coldDrawGaps = timingProbe.coldDrawGapsSnapshot()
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
          coreBuild,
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
          ...(registry ? {
            loaderDismissedAtMs: registry.loaderDismissedAtMs === null ? null : registry.loaderDismissedAtMs - startedMs,
            inFlightAtDismiss: registry.inFlightAtDismiss,
            completedAfterDismiss: registry.completedAfterDismiss,
            completedAfterDismissLabels: registry.completedAfterDismissLabels,
            playCompilesStarted: registry.playCompilesStarted,
            ...(registry.playCompilesPending > 0 ? { playCompilesPending: registry.playCompilesPending } : {}),
            ...(registry.playCompileLabels.length > 0 ? { playCompileLabels: registry.playCompileLabels } : {}),
          } : {}),
          ...(coldDrawGaps.length > 0 ? { coldDrawGaps } : {}),
          ...(deps.latePipelineCompiles ? { latePipelineCompiles: deps.latePipelineCompiles() } : {}),
          ...(deps.latePipelineCompileCount ? { latePipelineCompileCount: deps.latePipelineCompileCount() } : {}),
          ...nearCarsOf(deps.street(), v.eye),
        },
        summary: self.summary(),
        pick: options.pick ?? null,
        voxelAround,
        keyframes: [...keyframes],
        events: [...events],
        edits: [...edits],
        anomalies: recoveredCrashAnomaly && !anomalies.includes(recoveredCrashAnomaly) ? [recoveredCrashAnomaly, ...anomalies] : [...anomalies],
        ...(recoveryProbe.recoveredCrash ? { previousCrash: recoveryProbe.recoveredCrash } : {}),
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
        return { sent: true, id: res.id, ...(res.urgent ? { urgent: true } : {}) }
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
      const fitted = beacon ? fitBeaconPayload(trace, 60_000) : { body: JSON.stringify(trace), bytes: 0, trimmed: false }
      const body = fitted.body
      if (beacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          const ok = navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
          if (ok) {
            lastFlushedFrames = timingProbe.frames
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
        if (res.ok) lastFlushedFrames = timingProbe.frames
        return res.ok
      } catch {
        return false
      }
    },

    readTimelines(fromMs, toMs) {
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !lastRawPerf) return null
      const { timeline, steerParts, drawParts, overlayParts } = lastRawPerf
      if (!canRead(timeline) && !canRead(steerParts) && !canRead(drawParts) && !canRead(overlayParts)) return null
      if (toMs <= fromMs) return { fromMs, toMs, laps: {}, steerParts: {}, drawParts: {}, overlayParts: {} }
      return {
        fromMs,
        toMs,
        laps: readSpans(timeline, fromMs, toMs),
        steerParts: readSpans(steerParts, fromMs, toMs),
        drawParts: readSpans(drawParts, fromMs, toMs),
        overlayParts: readSpans(overlayParts, fromMs, toMs),
      }
    },

    clear() {
      lastRawPerf = null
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
      cooldowns.clear()
      hotNum[0] = 0
      hotNum[1] = NaN
      hotNum[2] = NaN
      hotNum[3] = 0
      blasts = 0
      invisibleHit = 0
      lateSectorInFrustum = 0
      stuck.origin = null
      stuck.elapsed = 0
      moverWasOverdue = false
      solidElapsed = 0
      inputLockupPose = null
      inputLockupElapsed = 0
      stuckThumbAt = null
      stuckThumbElapsed = 0
      blurHeldElapsed = 0
      lastFastMs = -Infinity
      lastHudMs = -Infinity
      lastPedMs = -Infinity
      lastMemMs = -Infinity
      for (let i = 0; i < probeList.length; i++) probeList[i].clear?.()
    },
  }

  if (deps.autoAttach !== false) {
    attachAll()
  }

  return self
}
