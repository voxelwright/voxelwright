// Single mandatory WebGPU pipeline registry, t=0 overlapped prewarm, soft idle scheduler,
// 2-frame hidden warmup helper, and self-healing `latePipelineCompile` telemetry (#1610).
//
// Strictly erasable TypeScript with zero browser-DOM globals required at module load so
// `engine/page/*`, `engine/blocks/*`, `engine/shader/*`, `engine/landing/*`, `engine/probe/*`,
// and Node headless tests all share the same registry cleanly.
import type { QualityTier } from './perf-mode.ts'
import { noteBusy, noteFirstUse } from './stall-blame.ts'

export type WarmPhase = 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio'

export const WARM_PHASES: readonly WarmPhase[] = ['boot', 'first5m', 'idle', 'lazy', 'studio']

const WARM_PHASE_SET: ReadonlySet<string> = new Set(WARM_PHASES)

export interface PipelineRegistrationMeta {
  /** Mandatory warmup lifecycle phase enforced statically by `scripts/pipeline-registry-lint.mjs`. */
  readonly warmPhase: WarmPhase
  /** Logical shader/module identifier for telemetry (defaults to descriptor.label or '(unlabeled)'). */
  readonly shaderId?: string
  /** Minimum quality tier at which this pipeline should be prewarmed (defaults to `'min'`). */
  readonly minTier?: QualityTier
  /** Explicit override constant mask/key; derived deterministically from descriptor constants if omitted. */
  readonly overrideMask?: string | number
  /** Active play/tool mode tag for telemetry (defaults to the device registry's current mode). */
  readonly mode?: string
  /** Explicit opt-in for synchronous creation (readback/tool/deterministic fallback). */
  readonly allowSync?: boolean
  /** Marks a multi-second monolithic pipeline (e.g. `march-shade`) so at most 1 compiles at a time without starving lightweight passes (#1796). */
  readonly heavy?: boolean
}

export interface LatePipelineCompileEvent {
  readonly label: string
  readonly shaderId: string
  readonly overrideMask: string
  readonly compileMs: number
  readonly elapsedSec: number
  readonly mode: string
  readonly warmPhase: WarmPhase
  readonly kind: 'render' | 'compute'
  readonly sync: boolean
}

export interface PrewarmTask {
  readonly id: string
  readonly warmPhase: WarmPhase
  readonly minTier?: QualityTier
  readonly run: () => unknown
}

export interface PrewarmBatchResult {
  readonly launched: number
  readonly succeeded: number
  readonly failed: number
  readonly skippedByPhase: number
  readonly skippedByTier: number
  readonly durationMs: number
  readonly ids: readonly string[]
}

/**
 * Passes made for a tier, each drawn once with nothing to draw, so the frame that first needs one does not pay its
 * first use (#1658). A hook whose pass is not made returns false.
 */
export const PASS_EFFECTS = [
  'drivingOptics', 'combatOptics', 'sparks', 'grass', 'cloth', 'trails', 'brick', 'wind', 'ambientAir', 'crumbs', 'hwUi',
] as const

// These passes have no frame history. Skip the second encoder, submission and validation round trip.
export const FIRST_FRAME_EFFECTS = [
  'combatTools', 'pagedPredict', 'avbdRubble', 'billows', 'flameTongues', 'dynamicSbv', 'storefrontSigns',
  ...PASS_EFFECTS,
] as const

export type HiddenWarmupEffect =
  | typeof FIRST_FRAME_EFFECTS[number]
  | 'boost'
  | 'tracers'
  | 'explosions'
  | 'glass'
  | 'rain'
  | 'tracks'
  | 'puffs'
  | 'pieces'
  | 'husk'
  | 'debrisShards'
  | 'gpuParticles'
  | 'sceneVel'

export const FIRST5M_WARMUP_EFFECTS: readonly HiddenWarmupEffect[] = [
  'boost',
  'tracers',
  'explosions',
  'glass',
  'rain',
  'tracks',
  'puffs',
  'pieces',
  'husk',
  'debrisShards',
  'gpuParticles',
  'sceneVel',
  ...FIRST_FRAME_EFFECTS,
]

const firstFrameOnly = new Set<HiddenWarmupEffect>(FIRST_FRAME_EFFECTS)

export interface HiddenWarmupFrameContext {
  readonly frameIndex: 0 | 1
  readonly device: GPUDevice
  readonly encoder: GPUCommandEncoder
  readonly colorTex: GPUTexture
  readonly colorView: GPUTextureView
  readonly velocityTex: GPUTexture
  readonly velocityView: GPUTextureView
  readonly reactiveTex: GPUTexture
  readonly reactiveView: GPUTextureView
  readonly depthTex: GPUTexture
  readonly depthView: GPUTextureView
  readonly displayTex: GPUTexture
  readonly displayView: GPUTextureView
  readonly width: number
  readonly height: number
  /** Registers a temporary GPU buffer or texture to be destroyed in `finally` after `onSubmittedWorkDone()`. */
  readonly deferDestroy: (resource: { destroy(): void }) => void
}

export type WarmDraw = (ctx: HiddenWarmupFrameContext) => boolean | void

/** Register scratch immediately so a later bind or encode failure cannot leak it. WebGPU initializes it to zero. */
export function warmupBuffer(ctx: HiddenWarmupFrameContext, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
  const buffer = ctx.device.createBuffer({ label: 'warmup-scratch', size, usage })
  ctx.deferDestroy(buffer)
  return buffer
}

export function warmupTexture(ctx: HiddenWarmupFrameContext, desc: GPUTextureDescriptor): GPUTexture {
  const texture = ctx.device.createTexture(desc)
  ctx.deferDestroy(texture)
  return texture
}

/** Dense, zero-based bindings, in shader order. */
export function warmupGroup(ctx: HiddenWarmupFrameContext, layout: GPUBindGroupLayout, ...resources: GPUBindingResource[]) {
  return ctx.device.createBindGroup({ layout, entries: resources.map((resource, binding) => ({ binding, resource })) })
}

export function warmupPass(ctx: HiddenWarmupFrameContext, pipeline: GPURenderPipeline, views: GPUTextureView[], depth = true) {
  const pass = ctx.encoder.beginRenderPass({
    label: `warmup-${pipeline.label}`,
    colorAttachments: views.map(view => ({ view, loadOp: 'load', storeOp: 'store' })),
    depthStencilAttachment: depth ? { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' } : undefined,
  })
  pass.setPipeline(pipeline)
  return pass
}

/** Binds a compute pipeline as a frame would and dispatches no workgroups: its first use, with no state touched. */
export function warmupDispatch(ctx: HiddenWarmupFrameContext, pipeline: GPUComputePipeline, ...groups: GPUBindGroup[]): void {
  const pass = ctx.encoder.beginComputePass({ label: `warmup-${pipeline.label}` })
  pass.setPipeline(pipeline)
  for (let i = 0; i < groups.length; i++) pass.setBindGroup(i, groups[i])
  pass.dispatchWorkgroups(0)
  pass.end()
}

/**
 * A pass made for this device says how to draw itself once with nothing to draw; the hidden frames run it at boot and
 * after a tier change. The last registration of a name wins.
 */
export function registerWarmDraw(device: GPUDevice, effect: HiddenWarmupEffect, draw: WarmDraw): void {
  stateFor(device).warmDraws.set(effect, draw)
}

/**
 * A hidden render pass for a warm draw: `velocity` adds the motion target. Nothing clears it, and a draw of no
 * instances leaves every texel as it was.
 */
export function warmupTargets(ctx: HiddenWarmupFrameContext, label: string, velocity: boolean): GPURenderPassEncoder {
  return ctx.encoder.beginRenderPass({
    label,
    colorAttachments: (velocity ? [ctx.colorView, ctx.velocityView] : [ctx.colorView]).map(view => ({ view, loadOp: 'load' as const, storeOp: 'store' as const })),
    depthStencilAttachment: { view: ctx.depthView, depthLoadOp: 'load', depthStoreOp: 'store' },
  })
}

export interface HiddenWarmupOptions {
  readonly sceneFormat: GPUTextureFormat
  readonly displayFormat: GPUTextureFormat
  readonly depthFormat?: GPUTextureFormat
  readonly width?: number
  readonly height?: number
  readonly frames?: number
  readonly isStopped?: () => boolean
  /** Optional per-effect warmup hooks invoked inside each hidden frame encoder. Return `false` if no real pass executed. */
  readonly effects?: Partial<Record<HiddenWarmupEffect, WarmDraw>>
  /** A tier changed in play: draw what is registered again, without rewriting the boot warmup's record. */
  readonly rewarm?: boolean
}

export interface HiddenWarmupResult {
  readonly frames: number
  readonly coveredEffects: readonly HiddenWarmupEffect[]
  readonly durationMs: number
  readonly workDoneMs: number
  readonly skipped: boolean
  readonly errors?: readonly string[]
}

export interface PipelineRegistrySnapshot {
  readonly activeTier: QualityTier
  readonly mode: string
  readonly loaderDismissed: boolean
  readonly loaderDismissedAtMs: number | null
  /** Async jobs occupying a device slot at dismissal, excluding queued requests. */
  readonly inFlightAtDismiss: number
  /** Successful completions from those slots, separate from compiles started in play. */
  readonly completedAfterDismiss: number
  readonly completedAfterDismissLabels: readonly string[]
  readonly totalCompiled: number
  readonly byPhase: Readonly<Record<WarmPhase, number>>
  readonly latePipelineCompiles: number
  readonly lateCompiles: readonly LatePipelineCompileEvent[]
  /**
   * Every compile asked for or started after the loader in play (#1736): idle ones, failed ones and ones still
   * compiling included, unlike `latePipelineCompiles` (completed, non-idle). Only studio and recovery are left out.
   */
  readonly playCompilesStarted: number
  /** Of `playCompilesStarted`, how many have not finished. */
  readonly playCompilesPending: number
  /** Labels of the first `playCompilesStarted` (at most 64). */
  readonly playCompileLabels: readonly string[]
  readonly idleQueuePending: number
  readonly idleCompiled: number
  readonly prewarmLaunched: number
  readonly prewarmCompleted: number
  readonly warmupFrames: number
  readonly warmupCoveredEffects: readonly HiddenWarmupEffect[]
  readonly warmupMs: number
  /** Pipelines first set on a pass encoder after `loaderDismissed` (`cold_draw` count, #1658 / #1924). */
  readonly coldDrawCount: number
  /** Labels of pipelines first set after `loaderDismissed` (capped at 128). */
  readonly coldDrawLabels: readonly string[]
  /**
   * Labels of pipelines made here that no pass has set yet: each is a `cold_draw` waiting for the frame that first
   * needs it, unless a warm draw sets it first (#1658).
   */
  readonly undrawnLabels: readonly string[]
}

interface IdleQueueEntry {
  readonly id: string
  readonly minTier: QualityTier
  readonly run: () => unknown
}

interface AsyncCompileWaiter {
  readonly priority: number
  readonly heavy: boolean
  readonly start: () => void
}

type CompileObserver = (label: string) => ((success: boolean) => void) | undefined

interface DeviceRegistryState {
  onBootCompile?: CompileObserver
  readonly openedAtMs: number
  activeTier: QualityTier
  mode: string
  loaderDismissed: boolean
  loaderDismissedAtMs: number | null
  inFlightAtDismiss: number
  completedAfterDismiss: number
  completedAfterDismissLabels: string[]
  totalCompiled: number
  byPhase: Record<WarmPhase, number>
  lateCompileCount: number
  lateCompiles: LatePipelineCompileEvent[]
  playStarted: number
  playPending: number
  playLabels: string[]
  readonly lateListeners: Set<(ev: LatePipelineCompileEvent) => void>
  readonly firstUseListeners: Set<(label: string) => void>
  idleQueue: IdleQueueEntry[]
  readonly idleEnqueuedIds: Set<string>
  idleInFlight: boolean
  idleCompiled: number
  lastIdleCompileAtMs: number
  prewarmLaunched: number
  prewarmCompleted: number
  warmupFrames: number
  warmupCoveredEffects: HiddenWarmupEffect[]
  warmupMs: number
  coldDrawCount: number
  coldDrawLabels: string[]
  /** Label to the number of pipelines of that name not yet set on a pass. */
  readonly undrawn: Map<string, number>
  /** Warm draws the passes registered as they were made. */
  readonly warmDraws: Map<HiddenWarmupEffect, WarmDraw>
  /** While a hidden warm draw encodes. */
  warming: boolean
  asyncCompileLimit: number
  asyncCompileInFlight: number
  heavyCompileInFlight: number
  readonly asyncCompileWaiters: AsyncCompileWaiter[]
}

const MAX_LATE_EVENTS = 128
const DEFAULT_IDLE_INTERVAL_MS = 200
const DEFAULT_IDLE_MAX_FRAME_MS = 10
const DEFAULT_IDLE_START_DELAY_MS = 15_000
/**
 * Bounds concurrent `device.create*PipelineAsync()` compiles per GPUDevice (#1660).
 * Unbounded `Promise.all` across 200+ pipelines spikes Dawn/Mesa RADV compiler IR RAM by
 * +2.28 GiB on cold shader caches (triggering OOM on 11 GiB UMA handhelds), whereas 2
 * concurrent compiles cuts cold GPU peak by >1 GiB with zero boot-time regression.
 */
export const DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES = 2

const TIER_RANK: Readonly<Record<QualityTier, number>> = {
  min: 0,
  med: 1,
  high: 2,
  ultra: 3,
}

const registryByDevice = new WeakMap<object, DeviceRegistryState>()

const perfNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())
const round2 = (n: number): number => Math.round(n * 100) / 100

/** Numeric rank for a `QualityTier` (`min: 0, med: 1, high: 2, ultra: 3`). */
export function tierRank(tier: QualityTier): number {
  return TIER_RANK[tier] ?? 0
}

/** Returns true when `activeTier` is at or above `minTier` (missing `minTier` defaults to `'min'`). */
export function tierAllows(activeTier: QualityTier, minTier: QualityTier = 'min'): boolean {
  return tierRank(activeTier) >= tierRank(minTier)
}

/** Validates a `WarmPhase` value at runtime (throws on invalid phase so mistakes surface immediately). */
export function assertWarmPhase(phase: unknown, label: string): WarmPhase {
  if (typeof phase !== 'string' || !WARM_PHASE_SET.has(phase)) {
    throw new Error(`pipeline-registry: invalid warmPhase "${String(phase)}" for pipeline "${label}"`)
  }
  return phase as WarmPhase
}

function stateFor(device: GPUDevice): DeviceRegistryState {
  let st = registryByDevice.get(device)
  if (!st) {
    st = {
      openedAtMs: perfNow(),
      activeTier: 'med',
      mode: 'play',
      loaderDismissed: false,
      loaderDismissedAtMs: null,
      inFlightAtDismiss: 0,
      completedAfterDismiss: 0,
      completedAfterDismissLabels: [],
      totalCompiled: 0,
      byPhase: { boot: 0, first5m: 0, idle: 0, lazy: 0, studio: 0 },
      lateCompileCount: 0,
      lateCompiles: [],
      playStarted: 0,
      playPending: 0,
      playLabels: [],
      lateListeners: new Set(),
      firstUseListeners: new Set(),
      idleQueue: [],
      idleEnqueuedIds: new Set(),
      idleInFlight: false,
      idleCompiled: 0,
      lastIdleCompileAtMs: -Infinity,
      prewarmLaunched: 0,
      prewarmCompleted: 0,
      warmupFrames: 0,
      warmupCoveredEffects: [],
      warmupMs: 0,
      coldDrawCount: 0,
      coldDrawLabels: [],
      undrawn: new Map(),
      warming: false,
      warmDraws: new Map(),
      asyncCompileLimit: DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES,
      asyncCompileInFlight: 0,
      heavyCompileInFlight: 0,
      asyncCompileWaiters: [],
    }
    registryByDevice.set(device, st)
  }
  return st
}

const MAX_CONCURRENT_HEAVY_COMPILES = 1

function isHeavyCompile(kind: 'render' | 'compute', label: string, meta: PipelineRegistrationMeta): boolean {
  if (typeof meta.heavy === 'boolean') return meta.heavy
  return kind === 'render' && (label === 'march' || label.startsWith('march '))
}

function compilePriorityFor(phase: WarmPhase, heavy: boolean): number {
  if (phase === 'idle' || phase === 'lazy' || phase === 'studio') return 3
  if (heavy) return 2
  if (phase === 'boot') return 0
  return 1
}

function hasCompileSlot(st: DeviceRegistryState): boolean {
  const limit = st.asyncCompileLimit
  return !(limit > 0) || !Number.isFinite(limit) || st.asyncCompileInFlight < limit
}

function canStartHeavy(st: DeviceRegistryState): boolean {
  const limit = st.asyncCompileLimit
  if (!(limit > 0) || !Number.isFinite(limit)) return true
  return st.heavyCompileInFlight < Math.min(limit, MAX_CONCURRENT_HEAVY_COMPILES)
}

function startBoundedAsyncCompile<T>(
  st: DeviceRegistryState,
  heavy: boolean,
  label: string,
  run: () => Promise<T>,
  draining: boolean,
): Promise<T> {
  const beforeDismiss = !st.loaderDismissed
  st.asyncCompileInFlight++
  if (heavy) st.heavyCompileInFlight++
  let promise: Promise<T>
  try {
    promise = run()
  } catch (err) {
    st.asyncCompileInFlight = Math.max(0, st.asyncCompileInFlight - 1)
    if (heavy) st.heavyCompileInFlight = Math.max(0, st.heavyCompileInFlight - 1)
    if (!draining) drainAsyncCompileWaiters(st)
    return Promise.reject(err)
  }
  // Record at slot release, before draining queued work or notifying downstream listeners.
  return Promise.resolve(promise).then(result => {
    if (beforeDismiss && st.loaderDismissed) {
      st.completedAfterDismiss++
      if (st.completedAfterDismissLabels.length < MAX_PLAY_LABELS) st.completedAfterDismissLabels.push(label)
    }
    releaseAsyncCompileSlot(st, heavy)
    return result
  }, error => {
    releaseAsyncCompileSlot(st, heavy)
    throw error
  })
}

function pickNextWaiterIndex(st: DeviceRegistryState): number {
  const allowHeavy = canStartHeavy(st)
  let bestIdx = -1
  let bestPri = Infinity
  for (let i = 0; i < st.asyncCompileWaiters.length; i++) {
    const w = st.asyncCompileWaiters[i]
    if (w.heavy && !allowHeavy) continue
    if (w.priority < bestPri) {
      bestPri = w.priority
      bestIdx = i
      if (bestPri === 0 && !w.heavy) break
    }
  }
  return bestIdx
}

function drainAsyncCompileWaiters(st: DeviceRegistryState): void {
  while (st.asyncCompileWaiters.length > 0 && hasCompileSlot(st)) {
    const idx = pickNextWaiterIndex(st)
    if (idx < 0) break
    const [next] = st.asyncCompileWaiters.splice(idx, 1)
    if (!next) break
    next.start()
  }
}

function runBoundedAsyncCompile<T>(
  st: DeviceRegistryState,
  priority: number,
  heavy: boolean,
  label: string,
  run: () => Promise<T>,
): Promise<T> {
  if (st.asyncCompileWaiters.length === 0 && hasCompileSlot(st) && (!heavy || canStartHeavy(st))) {
    return startBoundedAsyncCompile(st, heavy, label, run, false)
  }
  return new Promise<T>((resolve, reject) => {
    st.asyncCompileWaiters.push({
      priority,
      heavy,
      start: () => {
        startBoundedAsyncCompile(st, heavy, label, run, true).then(resolve, reject)
      },
    })
    drainAsyncCompileWaiters(st)
  })
}

function releaseAsyncCompileSlot(st: DeviceRegistryState, heavy: boolean): void {
  st.asyncCompileInFlight = Math.max(0, st.asyncCompileInFlight - 1)
  if (heavy) st.heavyCompileInFlight = Math.max(0, st.heavyCompileInFlight - 1)
  drainAsyncCompileWaiters(st)
}

/** Initializes or updates the pipeline registry state when a `GPUDevice` opens. */
export function initPipelineRegistry(
  device: GPUDevice,
  opts?: { readonly activeTier?: QualityTier; readonly mode?: string; readonly maxConcurrentCompiles?: number; readonly onBootCompile?: CompileObserver },
): void {
  const st = stateFor(device)
  if (opts?.onBootCompile) st.onBootCompile = opts.onBootCompile
  if (opts?.activeTier) st.activeTier = opts.activeTier
  if (opts?.mode) st.mode = opts.mode
  if (opts?.maxConcurrentCompiles !== undefined && Number.isFinite(opts.maxConcurrentCompiles) && opts.maxConcurrentCompiles >= 1) {
    st.asyncCompileLimit = Math.floor(opts.maxConcurrentCompiles)
    drainAsyncCompileWaiters(st)
  }
}

/** Updates the active `QualityTier` used to filter prewarm and idle compiles. */
export function setPipelineRegistryTier(device: GPUDevice, tier: QualityTier): void {
  stateFor(device).activeTier = tier
}

/** Updates the active telemetry mode tag (e.g. `'play'`, `'intro'`, `'arrival'`, `'podium'`, `'studio'`). */
export function setPipelineRegistryMode(device: GPUDevice, mode: string): void {
  if (mode) stateFor(device).mode = mode
}

/** Marks the boot loader as dismissed for `device`; any subsequent non-`'studio'` compile emits `latePipelineCompile`. */
export function markLoaderDismissed(device: GPUDevice): void {
  const st = stateFor(device)
  if (st.loaderDismissed) return
  delete st.onBootCompile
  st.loaderDismissed = true
  st.loaderDismissedAtMs = perfNow()
  st.inFlightAtDismiss = st.asyncCompileInFlight
}

/** Returns true once `markLoaderDismissed(device)` has been called. */
export function isLoaderDismissed(device: GPUDevice): boolean {
  return stateFor(device).loaderDismissed
}

/** Subscribes to structured `latePipelineCompile` events emitted after `loaderDismissed`. */
export function onLatePipelineCompile(
  device: GPUDevice,
  listener: (ev: LatePipelineCompileEvent) => void,
): () => void {
  const st = stateFor(device)
  st.lateListeners.add(listener)
  return () => { st.lateListeners.delete(listener) }
}

/** A pipeline made here that no pass has set yet (#1658). */
const unused = new WeakMap<object, { readonly label: string; readonly st: DeviceRegistryState }>()
const watched = new WeakSet<object>()
const ENCODERS = ['GPURenderPassEncoder', 'GPUComputePassEncoder', 'GPURenderBundleEncoder'] as const

function firstUse(pipeline: object, label: string, st: DeviceRegistryState): void {
  unused.delete(pipeline)
  const left = (st.undrawn.get(label) ?? 1) - 1
  if (left > 0) st.undrawn.set(label, left)
  else st.undrawn.delete(label)
  // A warm draw on hidden targets (a tier change's, #1658) is not a frame the player waits on.
  if (!st.loaderDismissed || st.warming) return
  st.coldDrawCount++
  if (st.coldDrawLabels.length < MAX_LATE_EVENTS) st.coldDrawLabels.push(label)
  noteFirstUse(label, perfNow())
  // Told before the pass sets it: a tab that dies in the build or the submit must already have the name written down.
  for (const fn of st.firstUseListeners) {
    try { fn(label) } catch { /* a listener must not break the frame */ }
  }
}

/** Has every pass encoder tell when it first sets a pipeline made here: one map lookup a call after that. */
function watchFirstUse(pipeline: object, label: string, st: DeviceRegistryState): void {
  unused.set(pipeline, { label, st })
  st.undrawn.set(label, (st.undrawn.get(label) ?? 0) + 1)
  for (const name of ENCODERS) {
    const proto = (globalThis as unknown as Record<string, { prototype?: { setPipeline?: (p: object) => void } } | undefined>)[name]?.prototype
    const set = proto?.setPipeline
    if (!proto || !set || watched.has(proto)) continue
    watched.add(proto)
    proto.setPipeline = function (this: unknown, p: object) {
      const u = unused.get(p)
      if (u !== undefined) firstUse(p, u.label, u.st)
      set.call(this, p)
    }
  }
}

/** Subscribes to the label of each pipeline a pass sets for the first time after `loaderDismissed`. */
export function onPipelineFirstUse(device: GPUDevice, listener: (label: string) => void): () => void {
  const st = stateFor(device)
  st.firstUseListeners.add(listener)
  return () => { st.firstUseListeners.delete(listener) }
}

/** Returns a shallow copy of all recorded `latePipelineCompile` events for `device`. */
export function getLatePipelineCompiles(device: GPUDevice): readonly LatePipelineCompileEvent[] {
  return stateFor(device).lateCompiles.slice()
}

/** Returns a full read-only snapshot of pipeline registry counters, warmup status, and late compile events. */
export function getPipelineRegistrySnapshot(device: GPUDevice): PipelineRegistrySnapshot {
  const st = stateFor(device)
  return {
    activeTier: st.activeTier,
    mode: st.mode,
    loaderDismissed: st.loaderDismissed,
    loaderDismissedAtMs: st.loaderDismissedAtMs,
    inFlightAtDismiss: st.inFlightAtDismiss,
    completedAfterDismiss: st.completedAfterDismiss,
    completedAfterDismissLabels: st.completedAfterDismissLabels.slice(),
    totalCompiled: st.totalCompiled,
    byPhase: { ...st.byPhase },
    latePipelineCompiles: st.lateCompileCount,
    lateCompiles: st.lateCompiles.slice(),
    playCompilesStarted: st.playStarted,
    playCompilesPending: st.playPending,
    playCompileLabels: st.playLabels.slice(),
    idleQueuePending: st.idleQueue.length,
    idleCompiled: st.idleCompiled,
    prewarmLaunched: st.prewarmLaunched,
    prewarmCompleted: st.prewarmCompleted,
    warmupFrames: st.warmupFrames,
    warmupCoveredEffects: st.warmupCoveredEffects.slice(),
    warmupMs: st.warmupMs,
    coldDrawCount: st.coldDrawCount,
    coldDrawLabels: st.coldDrawLabels.slice(),
    undrawnLabels: [...st.undrawn.keys()].sort(),
  }
}

/** Deterministically formats WGSL `override` constants into a stable telemetry `overrideMask` string. */
export function formatOverrideMask(
  explicit: string | number | undefined,
  ...constantMaps: readonly (Record<string, GPUPipelineConstantValue> | undefined)[]
): string {
  if (typeof explicit === 'number') return '0x' + (explicit >>> 0).toString(16)
  if (typeof explicit === 'string' && explicit.length > 0) return explicit
  const pairs: string[] = []
  for (const map of constantMaps) {
    if (!map) continue
    const keys = Object.keys(map).sort()
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      pairs.push(`${k}=${String(map[k])}`)
    }
  }
  return pairs.length > 0 ? pairs.join(',') : 'none'
}

function recordPipelineComplete(
  st: DeviceRegistryState,
  kind: 'render' | 'compute',
  sync: boolean,
  label: string,
  meta: PipelineRegistrationMeta,
  overrideMask: string,
  startedAtMs: number,
  initiatedAfterDismiss: boolean,
): void {
  const phase = assertWarmPhase(meta.warmPhase, label)
  st.totalCompiled++
  st.byPhase[phase] = (st.byPhase[phase] ?? 0) + 1
  const mode = meta.mode ?? st.mode
  // Async elapsed time includes waiting for JS to run the completion.
  // Keep its overlap visible without treating it as a blocking call.
  const doneAt = perfNow()
  noteBusy(sync ? 'compile' : 'async-compile', label, startedAtMs, doneAt)
  if (initiatedAfterDismiss && phase !== 'studio' && phase !== 'idle' && mode !== 'studio' && mode !== 'recovery') {
    const now = doneAt
    const compileMs = round2(Math.max(0, now - startedAtMs))
    const elapsedSec = st.loaderDismissedAtMs !== null
      ? round2(Math.max(0, (now - st.loaderDismissedAtMs) / 1000))
      : 0
    const ev: LatePipelineCompileEvent = {
      label,
      shaderId: meta.shaderId ?? label,
      overrideMask,
      compileMs,
      elapsedSec,
      mode,
      warmPhase: phase,
      kind,
      sync,
    }
    st.lateCompileCount++
    if (st.lateCompiles.length >= MAX_LATE_EVENTS) st.lateCompiles.shift()
    st.lateCompiles.push(ev)
    for (const fn of st.lateListeners) {
      try { fn(ev) } catch { /* listener errors must never break pipeline creation */ }
    }
  }
}

const MAX_PLAY_LABELS = 64

/** Whether a compile asked for now counts as one in play (#1736): after the loader, outside studio and recovery. */
function countsInPlay(st: DeviceRegistryState, meta: PipelineRegistrationMeta): boolean {
  const mode = meta.mode ?? st.mode
  return st.loaderDismissed && meta.warmPhase !== 'studio' && mode !== 'studio' && mode !== 'recovery'
}

/** Counts a compile in play at its request or, queued from before the loader went, at its start; returns its release. */
function countPlayCompile(st: DeviceRegistryState, label: string): () => void {
  st.playStarted++
  st.playPending++
  if (st.playLabels.length < MAX_PLAY_LABELS) st.playLabels.push(label)
  let done = false
  return () => {
    if (done) return
    done = true
    st.playPending = Math.max(0, st.playPending - 1)
  }
}

/** Runs a bounded async compile, counting it in play from whichever comes first after the loader: request or start. */
function trackedAsyncCompile<T>(
  st: DeviceRegistryState,
  kind: 'render' | 'compute',
  label: string,
  meta: PipelineRegistrationMeta,
  run: () => Promise<T>,
): Promise<T> {
  let release: (() => void) | null = countsInPlay(st, meta) ? countPlayCompile(st, label) : null
  let endBootCompile: ReturnType<CompileObserver>
  const heavy = isHeavyCompile(kind, label, meta)
  const priority = compilePriorityFor(meta.warmPhase, heavy)
  const finish = (success: boolean) => {
    release?.()
    try { endBootCompile?.(success) } catch { /* preserve the compile result */ }
  }
  return runBoundedAsyncCompile(st, priority, heavy, label, () => {
    if (!release && countsInPlay(st, meta)) release = countPlayCompile(st, label)
    // Queued requests have no device slot yet. Only name jobs that have actually started.
    try { endBootCompile = st.onBootCompile?.(label) } catch { /* telemetry must never prevent a compile */ }
    return run()
  }).then(
    result => { finish(true); return result },
    error => { finish(false); throw error },
  )
}

/**
 * Creates a render pipeline asynchronously through the central registry.
 * Every non-test render pipeline creation in `engine/` MUST route through this helper.
 */
export function createRenderPipelineAsync(
  device: GPUDevice,
  descriptor: GPURenderPipelineDescriptor,
  meta: PipelineRegistrationMeta,
): Promise<GPURenderPipeline> {
  const label = descriptor.label || meta.shaderId || '(unlabeled-render)'
  assertWarmPhase(meta.warmPhase, label)
  const st = stateFor(device)
  const overrideMask = formatOverrideMask(
    meta.overrideMask,
    descriptor.vertex?.constants,
    descriptor.fragment?.constants,
  )
  let startedAtMs = 0
  let initiatedAfterDismiss = false
  return trackedAsyncCompile(st, 'render', label, meta, () => {
    startedAtMs = perfNow()
    initiatedAfterDismiss = st.loaderDismissed
    return device.createRenderPipelineAsync(descriptor)
  }).then((pipeline) => {
    recordPipelineComplete(st, 'render', false, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
    watchFirstUse(pipeline, label, st)
    return pipeline
  })
}

/**
 * Creates a compute pipeline asynchronously through the central registry.
 * Every non-test compute pipeline creation in `engine/` MUST route through this helper.
 */
export function createComputePipelineAsync(
  device: GPUDevice,
  descriptor: GPUComputePipelineDescriptor,
  meta: PipelineRegistrationMeta,
): Promise<GPUComputePipeline> {
  const label = descriptor.label || meta.shaderId || '(unlabeled-compute)'
  assertWarmPhase(meta.warmPhase, label)
  const st = stateFor(device)
  const overrideMask = formatOverrideMask(meta.overrideMask, descriptor.compute?.constants)
  let startedAtMs = 0
  let initiatedAfterDismiss = false
  return trackedAsyncCompile(st, 'compute', label, meta, () => {
    startedAtMs = perfNow()
    initiatedAfterDismiss = st.loaderDismissed
    return device.createComputePipelineAsync(descriptor)
  }).then((pipeline) => {
    recordPipelineComplete(st, 'compute', false, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
    watchFirstUse(pipeline, label, st)
    return pipeline
  })
}

/**
 * Creates a render pipeline synchronously through the central registry.
 * Reserved for explicit readback/tool/deterministic-fallback paths (`allowSync: true`).
 */
export function createRenderPipeline(
  device: GPUDevice,
  descriptor: GPURenderPipelineDescriptor,
  meta: PipelineRegistrationMeta,
): GPURenderPipeline {
  const label = descriptor.label || meta.shaderId || '(unlabeled-render-sync)'
  assertWarmPhase(meta.warmPhase, label)
  const st = stateFor(device)
  const startedAtMs = perfNow()
  const initiatedAfterDismiss = st.loaderDismissed
  const overrideMask = formatOverrideMask(
    meta.overrideMask,
    descriptor.vertex?.constants,
    descriptor.fragment?.constants,
  )
  const release = countsInPlay(st, meta) ? countPlayCompile(st, label) : null
  let pipeline: GPURenderPipeline
  try { pipeline = device.createRenderPipeline(descriptor) } finally { release?.() }
  recordPipelineComplete(st, 'render', true, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
  watchFirstUse(pipeline, label, st)
  return pipeline
}

/**
 * Creates a compute pipeline synchronously through the central registry.
 * Reserved for explicit readback/tool/deterministic-fallback paths (`allowSync: true`).
 */
export function createComputePipeline(
  device: GPUDevice,
  descriptor: GPUComputePipelineDescriptor,
  meta: PipelineRegistrationMeta,
): GPUComputePipeline {
  const label = descriptor.label || meta.shaderId || '(unlabeled-compute-sync)'
  assertWarmPhase(meta.warmPhase, label)
  const st = stateFor(device)
  const startedAtMs = perfNow()
  const initiatedAfterDismiss = st.loaderDismissed
  const overrideMask = formatOverrideMask(meta.overrideMask, descriptor.compute?.constants)
  const release = countsInPlay(st, meta) ? countPlayCompile(st, label) : null
  let pipeline: GPUComputePipeline
  try { pipeline = device.createComputePipeline(descriptor) } finally { release?.() }
  recordPipelineComplete(st, 'compute', true, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
  watchFirstUse(pipeline, label, st)
  return pipeline
}

/**
 * Launches batched `Promise.all` async prewarming for `'boot'` and `'first5m'` tasks strictly
 * filtered to `activeTier`. Never prewarms `'studio'`, `'lazy'`, `'idle'`, or higher-tier tasks,
 * and never uses sequential `await` loops.
 */
export async function startOverlappedPrewarm(
  device: GPUDevice,
  tasks: readonly PrewarmTask[],
  opts?: {
    readonly activeTier?: QualityTier
    readonly isStopped?: () => boolean
    /** Optional concurrency cap (e.g. `2` on WebKit/Safari or in-place GPU recovery so serial Metal queues never stall). */
    readonly maxConcurrency?: number
  },
): Promise<PrewarmBatchResult> {
  const st = stateFor(device)
  const activeTier = opts?.activeTier ?? st.activeTier
  st.activeTier = activeTier
  const startedAt = perfNow()
  let skippedByPhase = 0
  let skippedByTier = 0
  const selected: PrewarmTask[] = []

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]
    assertWarmPhase(t.warmPhase, t.id)
    if (t.warmPhase !== 'boot' && t.warmPhase !== 'first5m') {
      skippedByPhase++
      continue
    }
    if (!tierAllows(activeTier, t.minTier)) {
      skippedByTier++
      continue
    }
    selected.push(t)
  }

  if (selected.length === 0 || opts?.isStopped?.()) {
    return {
      launched: 0,
      succeeded: 0,
      failed: 0,
      skippedByPhase,
      skippedByTier,
      durationMs: 0,
      ids: [],
    }
  }

  st.prewarmLaunched += selected.length
  let succeeded = 0
  let failed = 0
  const ids = selected.map((t) => t.id)
  const runOne = (task: PrewarmTask): Promise<void> =>
    Promise.resolve()
      .then(() => {
        if (opts?.isStopped?.()) return
        return task.run()
      })
      .then(
        () => {
          succeeded++
          st.prewarmCompleted++
        },
        (err: unknown) => {
          failed++
          st.prewarmCompleted++
          console.warn(`pipeline-registry prewarm "${task.id}" failed:`, err)
        },
      )

  const cap = opts?.maxConcurrency
  if (cap !== undefined && Number.isFinite(cap) && cap > 0 && cap < selected.length) {
    let cursor = 0
    const workers = Math.max(1, Math.floor(cap))
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < selected.length && !opts?.isStopped?.()) {
          const task = selected[cursor++]
          await runOne(task)
        }
      }),
    )
  } else {
    await Promise.all(selected.map(runOne))
  }

  return {
    launched: selected.length,
    succeeded,
    failed,
    skippedByPhase,
    skippedByTier,
    durationMs: round2(Math.max(0, perfNow() - startedAt)),
    ids,
  }
}

/**
 * Registers background `'idle'` tasks filtered to `activeTier` for soft frame-budgeted compilation.
 * Non-`'idle'` tasks and higher-tier tasks are ignored.
 */
export function enqueueIdlePrewarm(
  device: GPUDevice,
  tasks: readonly PrewarmTask[],
  opts?: { readonly activeTier?: QualityTier },
): number {
  const st = stateFor(device)
  const activeTier = opts?.activeTier ?? st.activeTier
  let added = 0
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i]
    assertWarmPhase(t.warmPhase, t.id)
    if (t.warmPhase !== 'idle') continue
    if (!tierAllows(activeTier, t.minTier)) continue
    if (st.idleEnqueuedIds.has(t.id)) continue
    st.idleEnqueuedIds.add(t.id)
    st.idleQueue.push({ id: t.id, minTier: t.minTier ?? 'min', run: t.run })
    added++
  }
  return added
}

/**
 * Softly drains at most 1 `'idle'` pipeline compile every `minIntervalMs` (default 200 ms)
 * only when the recent frame time is strictly under `maxFrameMs` (default 10 ms) and no other
 * idle compile is currently in flight.
 */
export function tickIdlePrewarm(
  device: GPUDevice,
  opts: {
    readonly nowMs: number
    readonly frameMs: number
    readonly isStopped?: () => boolean
    readonly minIntervalMs?: number
    readonly maxFrameMs?: number
    readonly startDelayMs?: number
    readonly onDrained?: () => void
  },
): boolean {
  const st = stateFor(device)
  if (st.idleInFlight || opts.isStopped?.()) return false
  const minIntervalMs = opts.minIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS
  const maxFrameMs = opts.maxFrameMs ?? DEFAULT_IDLE_MAX_FRAME_MS
  const startDelayMs = opts.startDelayMs ?? DEFAULT_IDLE_START_DELAY_MS

  if (!st.loaderDismissed) return false
  if (!Number.isFinite(opts.frameMs) || opts.frameMs >= maxFrameMs) return false
  if (st.loaderDismissedAtMs !== null && startDelayMs > 0 && opts.nowMs - st.loaderDismissedAtMs < startDelayMs) {
    return false
  }
  if (opts.nowMs - st.lastIdleCompileAtMs < minIntervalMs) return false

  // Pick the first task eligible for the current tier without dropping higher-tier tasks (L3: raising tier later warms them).
  const idx = st.idleQueue.findIndex((c) => tierAllows(st.activeTier, c.minTier))
  if (idx < 0) {
    opts.onDrained?.()
    return false
  }
  const [task] = st.idleQueue.splice(idx, 1)

  st.idleInFlight = true
  st.lastIdleCompileAtMs = opts.nowMs
  void Promise.resolve()
    .then(() => {
      if (opts.isStopped?.()) return
      return task.run()
    })
    .catch((err: unknown) => {
      console.warn(`pipeline-registry idle prewarm "${task.id}" failed:`, err)
    })
    .finally(() => {
      st.idleInFlight = false
      st.idleCompiled++
      if (!st.idleQueue.some((c) => tierAllows(st.activeTier, c.minTier))) {
        opts.onDrained?.()
      }
    })
  return true
}

/**
 * Executes 2 hidden offscreen warmup frames before loader dismiss covering the first-5-minute
 * gameplay effects (`boost`, `tracers`, `explosions`, `glass`, `rain`) and waits for
 * `device.queue.onSubmittedWorkDone()` so GPU drivers finalize PSO caches before gameplay begins.
 */
export async function runHiddenWarmupFrames(
  device: GPUDevice,
  opts: HiddenWarmupOptions,
): Promise<HiddenWarmupResult> {
  const st = stateFor(device)
  if (opts.isStopped?.()) {
    return { frames: 0, coveredEffects: [], durationMs: 0, workDoneMs: 0, skipped: true }
  }
  const frameCount = Math.max(1, Math.min(4, Math.floor(opts.frames ?? 2)))
  const width = Math.max(16, Math.floor(opts.width ?? 64))
  const height = Math.max(16, Math.floor(opts.height ?? 64))
  const depthFormat: GPUTextureFormat = opts.depthFormat ?? 'depth32float'
  const t0 = perfNow()

  const colorTex = device.createTexture({
    label: 'warmup-hidden-color',
    size: [width, height],
    format: opts.sceneFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
  })
  const velocityTex = device.createTexture({
    label: 'warmup-hidden-velocity',
    size: [width, height],
    format: 'rg16float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const reactiveTex = device.createTexture({
    label: 'warmup-hidden-reactive',
    size: [width, height],
    format: 'r8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const depthTex = device.createTexture({
    label: 'warmup-hidden-depth',
    size: [width, height],
    format: depthFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })
  const displayTex = device.createTexture({
    label: 'warmup-hidden-display',
    size: [width, height],
    format: opts.displayFormat,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
  })

  const covered = new Set<HiddenWarmupEffect>()
  const failedEffects = new Set<HiddenWarmupEffect>()
  const errors: string[] = []
  const deferredDestroy: { destroy(): void }[] = []
  const deferDestroy = (resource: { destroy(): void }) => { deferredDestroy.push(resource) }
  const hasErrorScope =
    typeof (device as Partial<GPUDevice>).pushErrorScope === 'function'
    && typeof (device as Partial<GPUDevice>).popErrorScope === 'function'
  let framesRun = 0
  let workDoneMs = 0

  try {
    const colorView = colorTex.createView()
    const velocityView = velocityTex.createView()
    const reactiveView = reactiveTex.createView()
    const depthView = depthTex.createView()
    const displayView = displayTex.createView()

    for (let f = 0; f < frameCount; f++) {
      if (opts.isStopped?.()) break

      // Seed the hidden color + velocity + reactive + depth attachments on its own command buffer so every
      // effect hook sees valid initialized targets and a failing hook can never invalidate the clear pass.
      const clearEncoder = device.createCommandEncoder({ label: `warmup-hidden-clear-frame-${f}` })
      const clearPass = clearEncoder.beginRenderPass({
        label: `warmup-hidden-clear-${f}`,
        colorAttachments: [
          { view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
          { view: velocityView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
          { view: reactiveView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
          depthClearValue: 0,
        },
      })
      clearPass.end()
      device.queue.submit([clearEncoder.finish()])

      for (let i = 0; i < FIRST5M_WARMUP_EFFECTS.length; i++) {
        const effect = FIRST5M_WARMUP_EFFECTS[i]
        const hook = opts.effects?.[effect] ?? st.warmDraws.get(effect)
        if (!hook || (f > 0 && firstFrameOnly.has(effect))) continue
        // Give each effect its own command encoder + validation error scope so a JS throw mid-pass or a
        // WebGPU validation error in one hook can never silently drop another hook's warmup draws (#1658).
        if (hasErrorScope) device.pushErrorScope('validation')
        let ran: boolean | void = false
        let threw: unknown = null
        try {
          const encoder = device.createCommandEncoder({ label: `warmup-hidden-frame-${f}-${effect}` })
          const ctx: HiddenWarmupFrameContext = {
            frameIndex: (f === 0 ? 0 : 1) as 0 | 1,
            device,
            encoder,
            colorTex,
            colorView,
            velocityTex,
            velocityView,
            reactiveTex,
            reactiveView,
            depthTex,
            depthView,
            displayTex,
            displayView,
            width,
            height,
            deferDestroy,
          }
          // Hooks are synchronous, so nothing but their own draws runs while this is set.
          st.warming = true
          ran = hook(ctx)
          device.queue.submit([encoder.finish()])
        } catch (err) {
          threw = err
        } finally {
          st.warming = false
        }
        let gpuErr: GPUError | null = null
        if (hasErrorScope) {
          try { gpuErr = await device.popErrorScope() } catch { /* device lost */ }
        }
        if (threw !== null || gpuErr !== null) {
          failedEffects.add(effect)
          covered.delete(effect)
          const msg = threw !== null
            ? (threw instanceof Error ? threw.message : String(threw))
            : (gpuErr?.message ?? 'WebGPU validation error')
          errors.push(`${effect}@f${f}: ${msg}`)
          console.warn(`pipeline-registry hidden warmup effect "${effect}" failed:`, threw ?? msg)
        } else if (ran !== false && !failedEffects.has(effect)) {
          covered.add(effect)
        }
      }

      framesRun++
    }

    const waitStart = perfNow()
    if (typeof device.queue.onSubmittedWorkDone === 'function') {
      await device.queue.onSubmittedWorkDone()
    }
    workDoneMs = round2(Math.max(0, perfNow() - waitStart))
  } finally {
    for (let i = deferredDestroy.length - 1; i >= 0; i--) {
      try { deferredDestroy[i].destroy() } catch { /* ignore */ }
    }
    try { colorTex.destroy() } catch { /* ignore */ }
    try { velocityTex.destroy() } catch { /* ignore */ }
    try { reactiveTex.destroy() } catch { /* ignore */ }
    try { depthTex.destroy() } catch { /* ignore */ }
    try { displayTex.destroy() } catch { /* ignore */ }
  }

  const durationMs = round2(Math.max(0, perfNow() - t0))
  const coveredEffects = FIRST5M_WARMUP_EFFECTS.filter((e) => covered.has(e))
  // A later tier's re-warm leaves the boot warmup's record as it was.
  if (!opts.rewarm) {
    st.warmupFrames = framesRun
    st.warmupCoveredEffects = coveredEffects.slice()
    st.warmupMs = durationMs
  }

  return {
    frames: framesRun,
    coveredEffects,
    durationMs,
    workDoneMs,
    skipped: false,
    ...(errors.length > 0 ? { errors } : {}),
  }
}
