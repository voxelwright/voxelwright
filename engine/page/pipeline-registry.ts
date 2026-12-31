// Single mandatory WebGPU pipeline registry, t=0 overlapped prewarm, soft idle scheduler,
// 2-frame hidden warmup helper, and self-healing `latePipelineCompile` telemetry (#1610).
//
// Strictly erasable TypeScript with zero browser-DOM globals required at module load so
// `engine/page/*`, `engine/blocks/*`, `engine/shader/*`, `engine/landing/*`, `engine/probe/*`,
// and Node headless tests all share the same registry cleanly.
import type { QualityTier } from './perf-mode.ts'
import { noteBusy, noteFirstUse } from './stall-blame.ts'

/**
 * `upgrade`: a better version of something the frame can already draw. The loader never waits for one. It takes only
 * spare slots before the loader goes, and carries on behind play.
 */
export type WarmPhase = 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio'

export const WARM_PHASES: readonly WarmPhase[] = ['boot', 'first5m', 'upgrade', 'idle', 'lazy', 'studio']

const WARM_PHASE_SET: ReadonlySet<string> = new Set(WARM_PHASES)

export interface PipelineRegistrationMeta {
  /** Mandatory warmup lifecycle phase enforced statically by `scripts/pipeline-registry-lint.ts`. */
  readonly warmPhase: WarmPhase
  /** Logical shader/module identifier for telemetry (defaults to descriptor.label, then the shader module and entry points). */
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
  /** Optional callback receiving the individual driver compile duration in ms (excluding queue wait) once created. */
  readonly onCompiled?: (compileMs: number) => void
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

// These passes have no frame history. Skip the second encoder, submission and validation round trip.
export const FIRST_FRAME_EFFECTS = [
  'combatTools', 'pagedPredict', 'avbdRubble', 'billows', 'flameTongues', 'dynamicSbv', 'storefrontSigns',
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
   * compiling included, unlike `latePipelineCompiles` (completed, non-idle). Studio and recovery are left out, and so
   * are upgrades, which have their own count below.
   */
  readonly playCompilesStarted: number
  /** Of `playCompilesStarted`, how many have not finished. */
  readonly playCompilesPending: number
  /** Labels of the first `playCompilesStarted` (at most 64). */
  readonly playCompileLabels: readonly string[]
  /** Upgrades asked for and not finished: what play still draws with a stand-in. */
  readonly upgradesPending: number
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
  /** Pipelines made here that no pass has set yet, studio ones aside: each is a first use still to be paid. */
  readonly undrawnLabels: readonly string[]
}

interface IdleQueueEntry {
  readonly id: string
  readonly minTier: QualityTier
  readonly run: () => unknown
}

interface AsyncCompileWaiter {
  priority: number
  readonly heavy: boolean
  readonly upgrade: boolean
  readonly label: string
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
  /** Labels of pipelines no pass has set yet, under the id `unused` holds them by. */
  readonly undrawn: Map<number, string>
  /** Those of them a warm draw can still set. */
  readonly warmable: Map<GPURenderPipeline | GPUComputePipeline, Warmable>
  /** Warm sweeps under way. */
  sweeping: number
  /** Set around a warm draw's encoding, so its first use is not counted as one in play. */
  warming: boolean
  asyncCompileLimit: number
  heavyCompileLimit: number
  asyncCompileInFlight: number
  heavyCompileInFlight: number
  upgradeInFlight: number
  upgradesPending: number
  /** Whether the march may leave variants to compile after the loader (`takesUpgrades`). */
  upgrades: boolean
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
const DEFAULT_MAX_CONCURRENT_HEAVY_COMPILES = 1

/** Safari, and every browser on an iPhone: it compiles a pipeline at its first draw and freezes for it. */
export function isWebKit(ua = typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : ''): boolean {
  return /AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua)
}

/** How many pipelines a machine compiles at once, and how many of those may be the march's multi-second shaders. */
export interface CompileSlots {
  readonly total: number
  readonly heavy: number
}

/**
 * A driver compiles one pipeline on one thread, so a desktop with threads and memory to spare takes more at once. A
 * phone, WebKit (one serial Metal queue) and a machine short of either stay at the cap that keeps memory down (#1660).
 * `memoryGb` is `navigator.deviceMemory`, which some browsers round down to 8 and others leave out.
 */
export function compileSlotsFor(machine: { readonly phone: boolean; readonly webkit: boolean; readonly cores?: number; readonly memoryGb?: number }): CompileSlots {
  const cores = machine.cores ?? 0
  if (!machine.phone && !machine.webkit && cores >= 8 && (machine.memoryGb ?? 8) >= 8) {
    return cores >= 16 ? { total: 8, heavy: 3 } : { total: 4, heavy: 2 }
  }
  return { total: DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES, heavy: DEFAULT_MAX_CONCURRENT_HEAVY_COMPILES }
}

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
      byPhase: { boot: 0, first5m: 0, upgrade: 0, idle: 0, lazy: 0, studio: 0 },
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
      warmable: new Map(),
      sweeping: 0,
      warming: false,
      asyncCompileLimit: DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES,
      heavyCompileLimit: DEFAULT_MAX_CONCURRENT_HEAVY_COMPILES,
      asyncCompileInFlight: 0,
      heavyCompileInFlight: 0,
      upgradeInFlight: 0,
      upgradesPending: 0,
      upgrades: false,
      asyncCompileWaiters: [],
    }
    registryByDevice.set(device, st)
  }
  return st
}

function isHeavyCompile(kind: 'render' | 'compute', label: string, meta: PipelineRegistrationMeta): boolean {
  if (typeof meta.heavy === 'boolean') return meta.heavy
  return kind === 'render' && (label === 'march' || label.startsWith('march '))
}

function compilePriorityFor(phase: WarmPhase, heavy: boolean): number {
  if (phase === 'upgrade') return 4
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
  return st.heavyCompileInFlight < Math.min(limit, st.heavyCompileLimit)
}

/** Behind the loader, two slots stay free of upgrades: with two in all, upgrades wait for the loader to go. */
function canStartUpgrade(st: DeviceRegistryState): boolean {
  return st.loaderDismissed || st.upgradeInFlight < st.asyncCompileLimit - DEFAULT_MAX_CONCURRENT_ASYNC_COMPILES
}

function startBoundedAsyncCompile<T>(
  st: DeviceRegistryState,
  heavy: boolean,
  upgrade: boolean,
  label: string,
  run: () => Promise<T>,
  draining: boolean,
): Promise<T> {
  const beforeDismiss = !st.loaderDismissed
  st.asyncCompileInFlight++
  if (heavy) st.heavyCompileInFlight++
  if (upgrade) st.upgradeInFlight++
  let promise: Promise<T>
  try {
    promise = run()
  } catch (err) {
    freeCompileSlot(st, heavy, upgrade)
    if (!draining) drainAsyncCompileWaiters(st)
    return Promise.reject(err)
  }
  // Record at slot release, before draining queued work or notifying downstream listeners.
  return Promise.resolve(promise).then(result => {
    if (beforeDismiss && st.loaderDismissed && !upgrade) {
      st.completedAfterDismiss++
      if (st.completedAfterDismissLabels.length < MAX_PLAY_LABELS) st.completedAfterDismissLabels.push(label)
    }
    releaseAsyncCompileSlot(st, heavy, upgrade)
    return result
  }, error => {
    releaseAsyncCompileSlot(st, heavy, upgrade)
    throw error
  })
}

function pickNextWaiterIndex(st: DeviceRegistryState): number {
  const allowHeavy = canStartHeavy(st), allowUpgrade = canStartUpgrade(st)
  let bestIdx = -1
  let bestPri = Infinity
  for (let i = 0; i < st.asyncCompileWaiters.length; i++) {
    const w = st.asyncCompileWaiters[i]
    if ((w.heavy && !allowHeavy) || (w.upgrade && !allowUpgrade)) continue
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
  upgrade: boolean,
  label: string,
  run: () => Promise<T>,
): Promise<T> {
  if (st.asyncCompileWaiters.length === 0 && hasCompileSlot(st) && (!heavy || canStartHeavy(st)) && (!upgrade || canStartUpgrade(st))) {
    return startBoundedAsyncCompile(st, heavy, upgrade, label, run, false)
  }
  return new Promise<T>((resolve, reject) => {
    st.asyncCompileWaiters.push({
      priority,
      heavy,
      upgrade,
      label,
      start: () => {
        startBoundedAsyncCompile(st, heavy, upgrade, label, run, true).then(resolve, reject)
      },
    })
    drainAsyncCompileWaiters(st)
  })
}

/**
 * Promotes waiting `upgrade` pipeline compiles whose label starts with `labelPrefix` ahead of sibling
 * upgrade sets (e.g. active tiled shade variant ahead of its day/night neighbour) without ever preempting
 * `boot`, `first5m`, non-upgrade `heavy`, or `idle` compiles (#2855).
 */
export function prioritizeUpgradeCompiles(device: GPUDevice, labelPrefix: string): void {
  const st = stateFor(device)
  let changed = false
  for (let i = 0; i < st.asyncCompileWaiters.length; i++) {
    const w = st.asyncCompileWaiters[i]
    if (w.upgrade && w.label.startsWith(labelPrefix) && w.priority > 3.5) {
      w.priority = 3.5
      changed = true
    }
  }
  if (changed) drainAsyncCompileWaiters(st)
}

function freeCompileSlot(st: DeviceRegistryState, heavy: boolean, upgrade: boolean): void {
  st.asyncCompileInFlight = Math.max(0, st.asyncCompileInFlight - 1)
  if (heavy) st.heavyCompileInFlight = Math.max(0, st.heavyCompileInFlight - 1)
  if (upgrade) st.upgradeInFlight = Math.max(0, st.upgradeInFlight - 1)
}

function releaseAsyncCompileSlot(st: DeviceRegistryState, heavy: boolean, upgrade: boolean): void {
  freeCompileSlot(st, heavy, upgrade)
  drainAsyncCompileWaiters(st)
}

/** Initializes or updates the pipeline registry state when a `GPUDevice` opens. */
export function initPipelineRegistry(
  device: GPUDevice,
  opts?: {
    readonly activeTier?: QualityTier
    readonly mode?: string
    readonly maxConcurrentCompiles?: number
    readonly maxHeavyCompiles?: number
    /** Let the march leave variants it has a stand-in for to compile after the loader. Off by default. */
    readonly upgrades?: boolean
    readonly onBootCompile?: CompileObserver
  },
): void {
  const st = stateFor(device)
  if (opts?.upgrades !== undefined) st.upgrades = opts.upgrades
  if (opts?.maxHeavyCompiles !== undefined && opts.maxHeavyCompiles >= 1) st.heavyCompileLimit = Math.floor(opts.maxHeavyCompiles)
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
  st.inFlightAtDismiss = st.asyncCompileInFlight - st.upgradeInFlight
  drainAsyncCompileWaiters(st)
}

/** Whether a variant asked for now, with a stand-in to draw meanwhile, may be made as an `upgrade`: only behind the loader. */
export function takesUpgrades(device: GPUDevice): boolean {
  const st = stateFor(device)
  return st.upgrades && !st.loaderDismissed
}

/** Whether this page opens on stand-ins at all: the same answer before and after the loader. */
export function opensOnStandIns(device: GPUDevice): boolean {
  return stateFor(device).upgrades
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
const unused = new WeakMap<object, { readonly id: number; readonly label: string; readonly st: DeviceRegistryState; readonly warmed?: boolean }>()
let lastPipelineId = 0
const watched = new WeakSet<object>()
const ENCODERS = ['GPURenderPassEncoder', 'GPUComputePassEncoder', 'GPURenderBundleEncoder'] as const

function firstUse(pipeline: object, id: number, label: string, st: DeviceRegistryState, warmed = false): void {
  // A warm draw sets it too: it stays tracked until the sweep has seen that draw pass validation.
  if (st.warming) return
  unused.delete(pipeline)
  st.undrawn.delete(id)
  st.warmable.delete(pipeline as GPURenderPipeline)
  if (!st.loaderDismissed) return
  if (warmed) {
    // No cold draw, but named in a stall report: whether the warm draw was enough shows there.
    noteFirstUse(`${label} (warmed)`, perfNow())
    return
  }
  st.coldDrawCount++
  if (st.coldDrawLabels.length < MAX_LATE_EVENTS) st.coldDrawLabels.push(label)
  noteFirstUse(label, perfNow())
  // Told before the pass sets it: a tab that dies in the build or the submit must already have the name written down.
  for (const fn of st.firstUseListeners) {
    try { fn(label) } catch { /* a listener must not break the frame */ }
  }
}

/** Has every pass encoder tell when it first sets a pipeline made here: one map lookup a call after that. */
function watchFirstUse(
  pipeline: GPURenderPipeline | GPUComputePipeline,
  label: string,
  st: DeviceRegistryState,
  phase: WarmPhase,
  descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
): void {
  const id = ++lastPipelineId
  unused.set(pipeline, { id, label, st })
  if (phase !== 'studio') {
    st.undrawn.set(id, label)
    const shape = drawShape(descriptor)
    if (shape.groups) st.warmable.set(pipeline, { id, label, shape })
  }
  for (const name of ENCODERS) {
    const proto = (globalThis as unknown as Record<string, { prototype?: { setPipeline?: (p: object) => void } } | undefined>)[name]?.prototype
    const set = proto?.setPipeline
    if (!proto || !set || watched.has(proto)) continue
    watched.add(proto)
    proto.setPipeline = function (this: unknown, p: object) {
      const u = unused.get(p)
      if (u !== undefined) firstUse(p, u.id, u.label, u.st, u.warmed)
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
    upgradesPending: st.upgradesPending,
    idleQueuePending: st.idleQueue.length,
    idleCompiled: st.idleCompiled,
    prewarmLaunched: st.prewarmLaunched,
    prewarmCompleted: st.prewarmCompleted,
    warmupFrames: st.warmupFrames,
    warmupCoveredEffects: st.warmupCoveredEffects.slice(),
    warmupMs: st.warmupMs,
    coldDrawCount: st.coldDrawCount,
    coldDrawLabels: st.coldDrawLabels.slice(),
    undrawnLabels: Array.from(st.undrawn.values()),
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
  const compileDurationMs = round2(Math.max(0, doneAt - startedAtMs))
  if (meta.onCompiled) {
    try { meta.onCompiled(compileDurationMs) } catch { /* telemetry must never break pipeline creation */ }
  }
  noteBusy(sync ? 'compile' : 'async-compile', label, startedAtMs, doneAt)
  if (initiatedAfterDismiss && phase !== 'studio' && phase !== 'idle' && phase !== 'upgrade' && mode !== 'studio' && mode !== 'recovery') {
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
  return st.loaderDismissed && meta.warmPhase !== 'studio' && meta.warmPhase !== 'upgrade' && mode !== 'studio' && mode !== 'recovery'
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
  const upgrade = meta.warmPhase === 'upgrade'
  const priority = compilePriorityFor(meta.warmPhase, heavy)
  if (upgrade) st.upgradesPending++
  const finish = (success: boolean) => {
    release?.()
    if (upgrade) st.upgradesPending--
    try { endBootCompile?.(success) } catch { /* preserve the compile result */ }
  }
  return runBoundedAsyncCompile(st, priority, heavy, upgrade, label, () => {
    if (!release && countsInPlay(st, meta)) release = countPlayCompile(st, label)
    // Queued requests have no device slot yet. Only name jobs that have actually started.
    try { if (!upgrade) endBootCompile = st.onBootCompile?.(label) } catch { /* telemetry must never prevent a compile */ }
    return run()
  }).then(
    result => { finish(true); return result },
    error => { finish(false); throw error },
  )
}

/**
 * Names a pipeline whose descriptor and registration both lack a label by its shader module and entry points, so
 * telemetry such as `coldDrawLabels` still points at a shader. `(unlabeled-render)` alone when neither is known.
 */
function fallbackPipelineLabel(
  kind: 'render' | 'compute' | 'render-sync' | 'compute-sync',
  descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor,
): string {
  const parts = 'compute' in descriptor
    ? [descriptor.compute?.module?.label, descriptor.compute?.entryPoint]
    : 'vertex' in descriptor
      ? [
          descriptor.vertex?.module?.label || descriptor.fragment?.module?.label,
          descriptor.vertex?.entryPoint,
          descriptor.fragment?.entryPoint,
        ]
      : []
  return `(${[`unlabeled-${kind}`, ...parts.filter(Boolean)].join(':')})`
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
  const label = descriptor.label || meta.shaderId || fallbackPipelineLabel('render', descriptor)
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
  }).then(async (pipeline) => {
    recordPipelineComplete(st, 'render', false, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
    watchFirstUse(pipeline, label, st, meta.warmPhase, descriptor)
    // An upgrade may arrive in play: its first use is paid here, not by the frame that picks it up.
    if (meta.warmPhase === 'upgrade') await warmUndrawnPipelines(device, { only: pipeline })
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
  const label = descriptor.label || meta.shaderId || fallbackPipelineLabel('compute', descriptor)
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
    watchFirstUse(pipeline, label, st, meta.warmPhase, descriptor)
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
  const label = descriptor.label || meta.shaderId || fallbackPipelineLabel('render-sync', descriptor)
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
  watchFirstUse(pipeline, label, st, meta.warmPhase, descriptor)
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
  const label = descriptor.label || meta.shaderId || fallbackPipelineLabel('compute-sync', descriptor)
  assertWarmPhase(meta.warmPhase, label)
  const st = stateFor(device)
  const startedAtMs = perfNow()
  const initiatedAfterDismiss = st.loaderDismissed
  const overrideMask = formatOverrideMask(meta.overrideMask, descriptor.compute?.constants)
  const release = countsInPlay(st, meta) ? countPlayCompile(st, label) : null
  let pipeline: GPUComputePipeline
  try { pipeline = device.createComputePipeline(descriptor) } finally { release?.() }
  recordPipelineComplete(st, 'compute', true, label, meta, overrideMask, startedAtMs, initiatedAfterDismiss)
  watchFirstUse(pipeline, label, st, meta.warmPhase, descriptor)
  return pipeline
}

// Warm draws (#1658). A driver finishes some of a pipeline's work at its first use, which in play is a stall of
// hundreds of milliseconds at the first crash, drive or nightfall. Each pipeline nothing has set yet is therefore set
// once on scratch resources, built from the layout it was made with, by a draw or dispatch read from a zeroed indirect
// buffer: no vertex, fragment or compute shader runs, so none can loop on zeroed data or write anything.

/** What setting a pipeline takes. `groups` is null when its layout was not seen being made (`layout: 'auto'`). */
interface DrawShape {
  readonly groups: LayoutGroups | null
  /** Absent for a compute pipeline. */
  readonly target?: {
    readonly colors: readonly (GPUTextureFormat | null)[]
    readonly depth: GPUTextureFormat | null
    readonly samples: number
    readonly vertexSlots: readonly number[]
  }
}

/** A pipeline a warm draw can still set: held only until that, or a pass, sets it. */
interface Warmable {
  readonly id: number
  readonly label: string
  readonly shape: DrawShape
}

/** Each bind group's entries in binding order; null for a slot the pipeline layout leaves empty. */
type LayoutGroups = readonly (readonly GPUBindGroupLayoutEntry[] | null)[]

const groupEntries = new WeakMap<object, readonly GPUBindGroupLayoutEntry[]>()
const pipelineGroups = new WeakMap<object, LayoutGroups>()
const rememberedProtos = new WeakSet<object>()

/** Keeps what each layout was made from: WebGPU has no way to ask a layout afterwards. */
function rememberLayouts(proto: GPUDevice | undefined): void {
  if (!proto?.createBindGroupLayout || !proto.createPipelineLayout || rememberedProtos.has(proto)) return
  rememberedProtos.add(proto)
  const makeGroup = proto.createBindGroupLayout
  const makeLayout = proto.createPipelineLayout
  proto.createBindGroupLayout = function (this: GPUDevice, descriptor) {
    const entries = Array.from(descriptor.entries)
    const layout = makeGroup.call(this, { ...descriptor, entries })
    groupEntries.set(layout, entries.sort((a, b) => a.binding - b.binding))
    return layout
  }
  proto.createPipelineLayout = function (this: GPUDevice, descriptor) {
    const bindGroupLayouts = Array.from(descriptor.bindGroupLayouts)
    const layout = makeLayout.call(this, { ...descriptor, bindGroupLayouts })
    const groups = bindGroupLayouts.map((group) => (group ? groupEntries.get(group) : null))
    if (!groups.includes(undefined)) pipelineGroups.set(layout, groups as LayoutGroups)
    return layout
  }
}
rememberLayouts((globalThis as { GPUDevice?: { prototype?: GPUDevice } }).GPUDevice?.prototype)

function drawShape(descriptor: GPURenderPipelineDescriptor | GPUComputePipelineDescriptor): DrawShape {
  const groups = typeof descriptor.layout === 'object' ? pipelineGroups.get(descriptor.layout) ?? null : null
  if (!('vertex' in descriptor)) return { groups }
  const vertexSlots: number[] = []
  Array.from(descriptor.vertex.buffers ?? []).forEach((buffer, slot) => { if (buffer) vertexSlots.push(slot) })
  return {
    groups,
    target: {
      colors: Array.from(descriptor.fragment?.targets ?? [], (target) => target?.format ?? null),
      depth: descriptor.depthStencil?.format ?? null,
      samples: descriptor.multisample?.count ?? 1,
      vertexSlots,
    },
  }
}

/** Storage binding size: a shader with a larger fixed array fails its warm draw's validation and is reported. */
const WARM_STORAGE_BYTES = 4 << 20
/** The largest uniform binding WebGPU guarantees. */
const WARM_UNIFORM_BYTES = 64 << 10

/** Zeroed scratch for one sweep, shared by key. A binding the pipeline writes gets a key of its own. */
function warmScratch(device: GPUDevice) {
  const buffers = new Map<string, GPUBuffer>()
  const textures = new Map<string, GPUTexture>()
  let samplers: [GPUSampler, GPUSampler] | null = null
  return {
    buffer(key: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
      let buffer = buffers.get(`${key}:${size}`)
      if (!buffer) buffers.set(`${key}:${size}`, buffer = device.createBuffer({ label: `warm-${key}`, size, usage }))
      return buffer
    },
    view(key: string, format: GPUTextureFormat, dimension: GPUTextureViewDimension, samples: number, usage: GPUTextureUsageFlags): GPUTextureView {
      let texture = textures.get(`${key}:${format}:${dimension}:${samples}`)
      if (!texture) {
        const layers = dimension === 'cube' || dimension === 'cube-array' ? 6 : dimension === '3d' ? 4 : 1
        textures.set(`${key}:${format}:${dimension}:${samples}`, texture = device.createTexture({
          label: `warm-${key}`,
          size: dimension === '1d' ? [4] : [4, 4, layers],
          dimension: dimension === '1d' ? '1d' : dimension === '3d' ? '3d' : '2d',
          format,
          sampleCount: samples,
          usage,
        }))
      }
      return texture.createView({ dimension })
    },
    sampler(comparison: boolean): GPUSampler {
      samplers ??= [device.createSampler({ label: 'warm-sampler' }), device.createSampler({ label: 'warm-compare', compare: 'less' })]
      return samplers[comparison ? 1 : 0]
    },
    destroy(): void {
      for (const buffer of buffers.values()) buffer.destroy()
      for (const texture of textures.values()) texture.destroy()
    },
  }
}

function warmResource(scratch: ReturnType<typeof warmScratch>, entry: GPUBindGroupLayoutEntry, written: () => string): GPUBindingResource {
  if (entry.buffer) {
    const type = entry.buffer.type ?? 'uniform'
    if (type === 'uniform') return { buffer: scratch.buffer('uniform', WARM_UNIFORM_BYTES, GPUBufferUsage.UNIFORM) }
    const size = Math.max(WARM_STORAGE_BYTES, Math.ceil((entry.buffer.minBindingSize ?? 0) / 4) * 4)
    return { buffer: scratch.buffer(type === 'storage' ? written() : 'read', size, GPUBufferUsage.STORAGE) }
  }
  if (entry.sampler) return scratch.sampler(entry.sampler.type === 'comparison')
  if (entry.texture) {
    const { sampleType, viewDimension = '2d', multisampled } = entry.texture
    const format = sampleType === 'depth' ? 'depth32float' : sampleType === 'sint' ? 'rgba8sint' : sampleType === 'uint' ? 'rgba8uint' : 'rgba8unorm'
    const usage = GPUTextureUsage.TEXTURE_BINDING | (multisampled ? GPUTextureUsage.RENDER_ATTACHMENT : 0)
    return scratch.view('sampled', format, viewDimension, multisampled ? 4 : 1, usage)
  }
  if (entry.storageTexture) {
    const { format, viewDimension = '2d', access } = entry.storageTexture
    return scratch.view(access === 'read-only' ? 'read-storage' : written(), format, viewDimension, 1, GPUTextureUsage.STORAGE_BINDING)
  }
  throw new Error(`no warm resource for binding ${entry.binding}`)
}

function encodeWarmDraw(
  device: GPUDevice,
  scratch: ReturnType<typeof warmScratch>,
  pipeline: GPURenderPipeline | GPUComputePipeline,
  label: string,
  groups: LayoutGroups,
  target: DrawShape['target'],
): void {
  let writes = 0
  const written = () => `written-${writes++}`
  const bound = groups.map((entries, index) => entries && {
    index,
    group: device.createBindGroup({
      layout: pipeline.getBindGroupLayout(index),
      entries: entries.map((entry) => ({ binding: entry.binding, resource: warmResource(scratch, entry, written) })),
    }),
    offsets: entries.filter((entry) => entry.buffer?.hasDynamicOffset).map(() => 0),
  })
  const bind = (pass: GPUComputePassEncoder | GPURenderPassEncoder) => {
    for (const b of bound) if (b) pass.setBindGroup(b.index, b.group, b.offsets)
  }
  const encoder = device.createCommandEncoder({ label: `warm-draw ${label}` })
  if (!target) {
    const pass = encoder.beginComputePass({ label: `warm-draw ${label}` })
    pass.setPipeline(pipeline as GPUComputePipeline)
    bind(pass)
    pass.dispatchWorkgroupsIndirect(scratch.buffer('indirect', 16, GPUBufferUsage.INDIRECT), 0)
    pass.end()
  } else {
    const { colors, depth, samples, vertexSlots } = target
    const attach = (key: string, format: GPUTextureFormat) => scratch.view(key, format, '2d', samples, GPUTextureUsage.RENDER_ATTACHMENT)
    const pass = encoder.beginRenderPass({
      label: `warm-draw ${label}`,
      colorAttachments: colors.map((format, i) => (format ? { view: attach(`target-${i}`, format), loadOp: 'clear', storeOp: 'discard' } : null)),
      ...(depth ? {
        depthStencilAttachment: {
          view: attach('depth', depth),
          ...(depth.startsWith('depth') ? { depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 } : {}),
          ...(depth.includes('stencil8') ? { stencilLoadOp: 'clear', stencilStoreOp: 'discard' } : {}),
        },
      } : {}),
    })
    pass.setPipeline(pipeline as GPURenderPipeline)
    bind(pass)
    for (const slot of vertexSlots) pass.setVertexBuffer(slot, scratch.buffer('vertex', WARM_UNIFORM_BYTES, GPUBufferUsage.VERTEX))
    pass.drawIndirect(scratch.buffer('indirect', 16, GPUBufferUsage.INDIRECT), 0)
    pass.end()
  }
  device.queue.submit([encoder.finish()])
}

export interface WarmSweepResult {
  /** Labels set on a pass with no validation error. */
  readonly drawn: readonly string[]
  readonly errors: readonly string[]
}

export interface WarmSweepOptions {
  readonly isStopped?: () => boolean
  /** At most this many pipelines. */
  readonly limit?: number
  /** This pipeline alone. */
  readonly only?: GPURenderPipeline | GPUComputePipeline
  /** Starts no warm draw after this long; the rest wait for quiet frames. */
  readonly maxMs?: number
  /** True while a notice covers the picture: a stall costs nothing then, so they go as fast as behind the loader. */
  readonly covered?: () => boolean
}

/** What the hidden frames give the sweep: it took under a second for 70 pipelines on an RTX 4090. */
const BOOT_SWEEP_MS = 4_000

/** Between two warm draws in play: long enough for a frame or two to be drawn. */
const WARM_GAP_MS = 32

/**
 * Sets the pipelines of `device` that no pass has set yet, each once. One whose layout is unknown, or whose warm draw
 * fails, stays in `undrawnLabels`. Behind the loader or a notice they go eight to a queue drain; in play one at a
 * time, with frames between.
 */
export async function warmUndrawnPipelines(device: GPUDevice, opts: WarmSweepOptions = {}): Promise<WarmSweepResult> {
  const st = stateFor(device)
  const drawn: string[] = []
  const errors: string[] = []
  const todo = Array.from(st.warmable).filter(([pipeline]) => !opts.only || pipeline === opts.only).slice(0, opts.limit)
  if (todo.length === 0) return { drawn, errors }
  const scratch = warmScratch(device)
  const checks: Promise<void>[] = []
  const startedAt = perfNow()
  const maxMs = opts.maxMs ?? Infinity
  let inBatch = 0
  st.sweeping++
  try {
    for (let i = 0; i < todo.length; i++) {
      if (opts.isStopped?.() || perfNow() - startedAt >= maxMs) break
      const [pipeline, { id, label, shape }] = todo[i]
      // A frame, or another sweep, may have reached it since the list was taken.
      if (!st.warmable.delete(pipeline)) continue
      let thrown: unknown = null
      device.pushErrorScope('validation')
      st.warming = true
      try {
        encodeWarmDraw(device, scratch, pipeline, label, shape.groups!, shape.target)
      } catch (error) {
        thrown = error
      } finally {
        st.warming = false
      }
      checks.push(device.popErrorScope().then((gpuError) => {
        const failed = thrown ?? gpuError
        if (failed !== null) {
          // Still tracked: its first use is to be paid, and counted, when a frame sets it.
          errors.push(`${label}: ${(failed as { message?: string }).message ?? String(failed)}`)
          return
        }
        drawn.push(label)
        // Not if a frame set it while the draw was being validated.
        if (unused.has(pipeline)) unused.set(pipeline, { id, label, st, warmed: true })
        st.undrawn.delete(id)
      }, () => {}))
      if (i === todo.length - 1) break
      if (st.loaderDismissed && !opts.covered?.()) {
        await new Promise<void>((resolve) => setTimeout(resolve, WARM_GAP_MS))
      } else if (++inBatch >= 8) {
        inBatch = 0
        await device.queue.onSubmittedWorkDone()
      }
    }
    await device.queue.onSubmittedWorkDone()
    await Promise.all(checks)
  } catch (error) {
    console.warn('pipeline warm sweep stopped', error)
  } finally {
    st.sweeping--
    scratch.destroy()
  }
  if (errors.length > 0) console.warn(`pipeline warm draws failed:\n${errors.join('\n')}`)
  return { drawn, errors }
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
    // A quiet frame with nothing queued sets one pipeline made since the last sweep, at the queue's own pace.
    if (st.warmable.size > 0 && st.sweeping === 0 && st.asyncCompileInFlight === 0) {
      st.lastIdleCompileAtMs = opts.nowMs
      void warmUndrawnPipelines(device, { isStopped: opts.isStopped, limit: 1 })
      return false
    }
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
        const hook = opts.effects?.[effect]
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
          ran = hook(ctx)
          device.queue.submit([encoder.finish()])
        } catch (err) {
          threw = err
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

    // Whatever the hooks above did not reach, within a budget: the loader has a deadline of its own.
    errors.push(...(await warmUndrawnPipelines(device, { isStopped: opts.isStopped, maxMs: BOOT_SWEEP_MS })).errors)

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
  st.warmupFrames = framesRun
  st.warmupCoveredEffects = coveredEffects.slice()
  st.warmupMs = durationMs

  return {
    frames: framesRun,
    coveredEffects,
    durationMs,
    workDoneMs,
    skipped: false,
    ...(errors.length > 0 ? { errors } : {}),
  }
}
