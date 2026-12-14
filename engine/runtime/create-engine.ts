// Place-agnostic `createEngine(config)` + `engine.use(...)` plugin lifecycle runtime (#1506, Wave 3A).
//
// Composes Wave 2's standalone `AppHsm` (`app-hsm.ts`) and monotonic `SimClock` (`sim-clock.ts`) with
// validated `PlaceManifest` contracts (`place-manifest.ts`) and typed lifecycle hooks:
//   boot -> fixedUpdate (accumulator) -> frame -> render -> teardown (reverse order)
//
// Zero place-specific logic and zero outer-layer imports so `engine/page/runtime/` lifts directly
// into `engine/runtime/` in Wave 4 (#1508).

import {
  createAppHsm,
  getActiveAppHsm,
  setActiveAppHsm,
  type AppHsm,
  type AppHsmOptions,
  type AppHsmSnapshot,
} from './app-hsm.ts'
import {
  createSimClock,
  getActiveSimClock,
  setActiveSimClock,
  type SimClock,
  type SimClockOptions,
  type SimClockSnapshot,
} from './sim-clock.ts'
import {
  createStaticWeatherAdapter,
  parsePlaceManifest,
  type PlaceManifest,
  type WeatherAdapter,
  type WeatherAdapterRegistry,
} from './place-manifest.ts'

export type EngineState = 'idle' | 'booting' | 'running' | 'stopping' | 'stopped' | 'failed'

export interface FixedStepInfo {
  /** Fixed simulation timestep in seconds (e.g. `1 / 60`). */
  readonly fixedDt: number
  /** Monotonic fixed-step simulation time in seconds after advancing this substep. */
  readonly simTime: number
  /** 0-based substep index within the current tick (`0 .. stepCount - 1`). */
  readonly stepIndex: number
  /** Total fixed substeps planned for the current tick. */
  readonly stepCount: number
}

export interface FrameStepInfo {
  /** Clamped unscaled wall delta in seconds (`[0, clock.maxDt]`). */
  readonly rawDt: number
  /** Effective scaled simulation delta in seconds (`0` when paused). */
  readonly dt: number
  /** Fixed-step interpolation alpha in `[0, 1)` (`accumulator / fixedDt`). */
  readonly alpha: number
  /** Monotonic simulation time in seconds (`clock.simTime`). */
  readonly simTime: number
  /** Epoch-offset world time in seconds (`clock.worldTime`). */
  readonly worldTime: number
  /** Number of `fixedUpdate` substeps run during this tick. */
  readonly fixedSteps: number
  /** Monotonic 1-based executed frame counter. */
  readonly frameIndex: number
  /** High-resolution wall timestamp in milliseconds for this frame (from scheduler/rAF or `tick(_, wallNowMs)`). */
  readonly wallNowMs: number
  /** True when simulation stepping is paused by HSM pause reasons or modals. */
  readonly simPaused: boolean
  /** True when 3D rendering is paused (`hsm.renderPaused`). */
  readonly renderPaused: boolean
  /** True when an opaque fullscreen modal covers the 3D scene (`hsm.opaqueCover`). */
  readonly opaqueCover: boolean
}

export interface RenderStepInfo {
  /** Fixed-step interpolation alpha in `[0, 1)`. */
  readonly alpha: number
  /** Clamped unscaled wall delta in seconds. */
  readonly rawDt: number
  /** Effective scaled simulation delta in seconds. */
  readonly dt: number
  /** Monotonic 1-based executed frame counter matching `FrameStepInfo.frameIndex`. */
  readonly frameIndex: number
  /** High-resolution wall timestamp in milliseconds matching `FrameStepInfo.wallNowMs`. */
  readonly wallNowMs: number
}

export interface EngineTickResult {
  /** False when `hsm.frameSuspended` is active (App Shell suspended or GPU lost) before running work. */
  readonly executed: boolean
  readonly skipReason: 'frame-suspended' | null
  readonly frameIndex: number
  readonly rawDt: number
  readonly dt: number
  readonly fixedSteps: number
  readonly rendered: boolean
  readonly alpha: number
  readonly simPaused: boolean
  readonly renderPaused: boolean
}

export interface EngineFrameScheduler {
  requestFrame(cb: (nowMs: number) => void): number
  cancelFrame(handle: number): void
  nowMs?: () => number
}

export interface EngineContext<TServices extends Record<string, unknown> = Record<string, unknown>> {
  readonly engine: Engine<TServices>
  /** Validated `PlaceManifest`, or `null` for place-free engines (e.g. standalone sandboxes). */
  readonly place: PlaceManifest | null
  readonly hsm: AppHsm
  readonly clock: SimClock
  /** Resolved global weather adapter (explicit `config.weather`, static manifest adapter, or registry match). */
  readonly weather: WeatherAdapter | null
  /** Typed shared services bag supplied via `config.services`. */
  readonly services: TServices
  /** Cancellation signal aborted when `engine.teardown()` starts or `engine.boot()` fails. */
  readonly signal: AbortSignal
  readonly fixedDt: number
  readonly maxFixedSubsteps: number
}

export interface EnginePlugin<TServices extends Record<string, unknown> = Record<string, unknown>> {
  /** Unique plugin identifier (non-empty string). */
  readonly id: string
  /** Optional priority ordering (lower runs earlier in boot/update/render and later in teardown; default `0`). */
  readonly order?: number
  /** Optional plugin IDs that must be registered and booted before this plugin. */
  readonly requires?: readonly string[]
  /** Called once during `engine.boot()` in topological + priority order. */
  readonly boot?: (ctx: EngineContext<TServices>) => void | Promise<void>
  /**
   * Called zero or more times per tick with a fixed timestep while `!simPaused`.
   * Note: `step` is a reused zero-allocation view valid for the duration of the call.
   */
  readonly fixedUpdate?: (ctx: EngineContext<TServices>, step: FixedStepInfo) => void
  /**
   * Called once per non-suspended tick after `fixedUpdate` (including when paused, with `dt = 0`).
   * Note: `frame` is a reused zero-allocation view valid for the duration of the call.
   */
  readonly frame?: (ctx: EngineContext<TServices>, frame: FrameStepInfo) => void
  /**
   * Called once per non-suspended tick after `frame`, skipped when `hsm.renderPaused || hsm.opaqueCover`.
   * Note: `render` is a reused zero-allocation view valid for the duration of the call.
   */
  readonly render?: (ctx: EngineContext<TServices>, render: RenderStepInfo) => void
  /**
   * Called once during `engine.teardown()` (or boot rollback) in reverse boot order.
   * Re-entrant `ctx.engine.teardown()` calls made while this hook is active (synchronously or after
   * yielding microtasks/timers) resolve immediately without self-awaiting outer shutdown completion,
   * while independent external `engine.teardown()` callers continue waiting for full completion.
   */
  readonly teardown?: (ctx: EngineContext<TServices>) => void | Promise<void>
}

interface EngineConfigBase {
  /** Optional `PlaceManifest` object or raw JSON/object (validated via `parsePlaceManifest`). */
  readonly place?: PlaceManifest | unknown
  /** Existing `AppHsm` instance (caller-owned) or options to construct an engine-owned `AppHsm`. */
  readonly hsm?: AppHsm | AppHsmOptions
  /** Existing `SimClock` instance or options to construct an engine-owned `SimClock`. */
  readonly clock?: SimClock | SimClockOptions
  /** Fixed simulation timestep in seconds (default `1 / 60`). */
  readonly fixedDt?: number
  /** Maximum fixed substeps executed per tick before clamping the accumulator (default `4`). */
  readonly maxFixedSubsteps?: number
  /** Explicit pluggable global weather adapter (overrides manifest/registry resolution). */
  readonly weather?: WeatherAdapter
  /** Registry used to resolve `place.weather.kind === 'custom'` adapters when `config.weather` is omitted. */
  readonly weatherRegistry?: WeatherAdapterRegistry
  /** Injectable rAF scheduler for `start()` / `stop()` (defaults to browser `requestAnimationFrame`). */
  readonly scheduler?: EngineFrameScheduler | null
  /** When true, registers `hsm` and `clock` as active page singletons on `boot()` and restores previous values on cleanup (default `false`). */
  readonly registerActiveGlobals?: boolean
  /** Error handler invoked if a `start()` frame loop callback throws (stops the loop; never swallows). */
  readonly onError?: (err: unknown, phase: 'frame-loop') => void
}

/**
 * Engine configuration. Requires `services` whenever `TServices` declares required properties.
 */
export type EngineConfig<TServices extends Record<string, unknown> = Record<string, unknown>> =
  Record<string, never> extends TServices
    ? EngineConfigBase & { readonly services?: TServices }
    : EngineConfigBase & { readonly services: TServices }

export interface EngineSnapshot {
  readonly state: EngineState
  readonly placeId: string | null
  readonly plugins: readonly string[]
  readonly bootedPlugins: readonly string[]
  readonly frameIndex: number
  readonly accumulator: number
  readonly fixedDt: number
  readonly loopActive: boolean
  readonly hsm: AppHsmSnapshot
  readonly clock: SimClockSnapshot
}

export interface Engine<TServices extends Record<string, unknown> = Record<string, unknown>> {
  readonly state: EngineState
  readonly place: PlaceManifest | null
  readonly hsm: AppHsm
  readonly clock: SimClock
  readonly weather: WeatherAdapter | null
  readonly services: TServices
  readonly plugins: readonly string[]
  readonly frameIndex: number
  readonly loopActive: boolean

  /** Registers a plugin before `boot()`. Returns `this` for fluent chaining. */
  use(plugin: EnginePlugin<TServices>): Engine<TServices>
  /** Returns whether a plugin with `id` is registered. */
  hasPlugin(id: string): boolean
  /** Resolves plugin dependencies and boots all registered plugins in deterministic order. */
  boot(): Promise<void>
  /** Advances one deterministic engine tick (sync HSM->clock, fixedUpdate substeps, frame, render). */
  tick(rawDtSec: number, wallNowMs?: number): EngineTickResult
  /** Starts the frame scheduler loop (auto-suspends while `hsm.frameSuspended`, zero per-frame allocations). */
  start(): void
  /** Stops the frame scheduler loop without tearing down plugins. */
  stop(): void
  /** Idempotently stops the loop and tears down all booted plugins in reverse boot order. */
  teardown(): Promise<void>
  /** Returns an immutable point-in-time diagnostic snapshot. */
  snapshot(): EngineSnapshot
}

const DEFAULT_FIXED_DT = 1 / 60
const DEFAULT_MAX_FIXED_SUBSTEPS = 4

interface ActiveGlobalRegistration {
  readonly hsm: AppHsm
  readonly clock: SimClock
}

/** Live stack of engines that opted into `registerActiveGlobals`, preventing out-of-order teardown from restoring a stopped engine. */
const activeGlobalStack: ActiveGlobalRegistration[] = []
let baseActiveGlobals: ActiveGlobalRegistration | null = null

function isAppHsm(value: unknown): value is AppHsm {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return typeof rec.pushModal === 'function' && typeof rec.snapshot === 'function' && typeof rec.destroy === 'function'
}

function isSimClock(value: unknown): value is SimClock {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  return typeof rec.step === 'function' && typeof rec.snapshot === 'function' && typeof rec.setPaused === 'function'
}

function defaultBrowserScheduler(): EngineFrameScheduler | null {
  if (typeof requestAnimationFrame !== 'function' || typeof cancelAnimationFrame !== 'function') return null
  return {
    requestFrame: (cb) => requestAnimationFrame(cb),
    cancelFrame: (handle) => cancelAnimationFrame(handle),
    nowMs: () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()),
  }
}

interface RegisteredPlugin<TServices extends Record<string, unknown>> {
  readonly plugin: EnginePlugin<TServices>
  readonly order: number
  readonly regIndex: number
  readonly requires: readonly string[]
}

/**
 * Deterministic topological sort respecting `requires` edges and breaking ties by
 * `(order ascending, registrationIndex ascending)`.
 */
function resolvePluginOrder<TServices extends Record<string, unknown>>(
  entries: readonly RegisteredPlugin<TServices>[],
): RegisteredPlugin<TServices>[] {
  const byId = new Map<string, RegisteredPlugin<TServices>>()
  for (const entry of entries) byId.set(entry.plugin.id, entry)

  const inDegree = new Map<string, number>()
  const dependents = new Map<string, RegisteredPlugin<TServices>[]>()
  for (const entry of entries) {
    inDegree.set(entry.plugin.id, 0)
    dependents.set(entry.plugin.id, [])
  }

  for (const entry of entries) {
    const seenReq = new Set<string>()
    for (const reqId of entry.requires) {
      if (!byId.has(reqId)) {
        throw new Error(
          `Engine boot failed: plugin "${entry.plugin.id}" requires missing plugin "${reqId}". Register "${reqId}" with engine.use(...) before calling boot().`,
        )
      }
      if (seenReq.has(reqId)) continue
      seenReq.add(reqId)
      dependents.get(reqId)!.push(entry)
      inDegree.set(entry.plugin.id, (inDegree.get(entry.plugin.id) ?? 0) + 1)
    }
  }

  const comparePriority = (a: RegisteredPlugin<TServices>, b: RegisteredPlugin<TServices>): number =>
    a.order !== b.order ? a.order - b.order : a.regIndex - b.regIndex

  const ready: RegisteredPlugin<TServices>[] = []
  for (const entry of entries) {
    if (inDegree.get(entry.plugin.id) === 0) ready.push(entry)
  }
  ready.sort(comparePriority)

  const ordered: RegisteredPlugin<TServices>[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    ordered.push(current)
    for (const dep of dependents.get(current.plugin.id)!) {
      const nextDeg = (inDegree.get(dep.plugin.id) ?? 1) - 1
      inDegree.set(dep.plugin.id, nextDeg)
      if (nextDeg === 0) {
        ready.push(dep)
        ready.sort(comparePriority)
      }
    }
  }

  if (ordered.length !== entries.length) {
    const stuck = entries
      .filter((e) => (inDegree.get(e.plugin.id) ?? 0) > 0)
      .map((e) => e.plugin.id)
    throw new Error(
      `Engine boot failed: circular plugin dependency detected among [${stuck.join(', ')}]. Break the cycle in plugin "requires".`,
    )
  }

  return ordered
}

/**
 * Creates a standalone, place-agnostic Voxelwright engine runtime composing `AppHsm`, `SimClock`,
 * optional validated `PlaceManifest`, pluggable weather adapter, and typed plugin lifecycle hooks.
 */
export function createEngine<TServices extends Record<string, unknown> = Record<string, unknown>>(
  ...args: Record<string, never> extends TServices
    ? [config?: EngineConfig<TServices>]
    : [config: EngineConfig<TServices>]
): Engine<TServices> {
  const config = (args[0] ?? {}) as EngineConfigBase & { readonly services?: TServices }
  const fixedDt = config.fixedDt ?? DEFAULT_FIXED_DT
  if (!Number.isFinite(fixedDt) || fixedDt <= 0) {
    throw new Error(`createEngine: config.fixedDt got ${String(fixedDt)}; expected a finite positive timestep in seconds (e.g. 1 / 60)`)
  }
  const maxFixedSubsteps = config.maxFixedSubsteps ?? DEFAULT_MAX_FIXED_SUBSTEPS
  if (!Number.isInteger(maxFixedSubsteps) || maxFixedSubsteps < 1) {
    throw new Error(
      `createEngine: config.maxFixedSubsteps got ${String(maxFixedSubsteps)}; expected a positive integer >= 1`,
    )
  }

  const place: PlaceManifest | null = config.place !== undefined ? parsePlaceManifest(config.place) : null

  let weather: WeatherAdapter | null = config.weather ?? null
  if (!weather && place) {
    switch (place.weather.kind) {
      case 'static':
        weather = createStaticWeatherAdapter(place.weather)
        break
      case 'custom': {
        const found = config.weatherRegistry?.get(place.weather.adapterId)
        if (!found) {
          const detail = config.weatherRegistry
            ? `registered: ${config.weatherRegistry.list().join(', ') || 'none'}`
            : 'no config.weatherRegistry provided'
          throw new Error(
            `createEngine: weather adapter "${place.weather.adapterId}" required by place "${place.id}" is unavailable (${detail}); pass config.weather or register "${place.weather.adapterId}" in config.weatherRegistry`,
          )
        }
        weather = found
        break
      }
      case 'http-observation':
        // Transport-specific HTTP observation adapters are supplied by the host via `config.weather`.
        weather = null
        break
      default: {
        const _exhaustive: never = place.weather
        void _exhaustive
      }
    }
  }

  const ownsHsm = !isAppHsm(config.hsm)
  const hsm: AppHsm = isAppHsm(config.hsm) ? config.hsm : createAppHsm(config.hsm)
  const clock: SimClock = isSimClock(config.clock) ? config.clock : createSimClock(config.clock)
  const services = (config.services ?? ({} as TServices))
  const scheduler: EngineFrameScheduler | null =
    config.scheduler !== undefined ? config.scheduler : defaultBrowserScheduler()
  const registerActiveGlobals = config.registerActiveGlobals === true

  let state: EngineState = 'idle'
  let frameIndex = 0
  let accumulator = 0
  let fixedSimTime = clock.simTime

  const registered: RegisteredPlugin<TServices>[] = []
  const registeredIds = new Set<string>()
  const bootedPlugins: EnginePlugin<TServices>[] = []

  // Pre-compiled bound dense hook lists populated at `boot()` for zero-allocation ticks.
  let fixedHooks: ((ctx: EngineContext<TServices>, step: FixedStepInfo) => void)[] = []
  let frameHooks: ((ctx: EngineContext<TServices>, frame: FrameStepInfo) => void)[] = []
  let renderHooks: ((ctx: EngineContext<TServices>, render: RenderStepInfo) => void)[] = []

  // Mutable zero-allocation step payloads passed as readonly views into hooks.
  const fixedStepView = { fixedDt, simTime: 0, stepIndex: 0, stepCount: 0 }
  const frameStepView = {
    rawDt: 0,
    dt: 0,
    alpha: 0,
    simTime: 0,
    worldTime: 0,
    fixedSteps: 0,
    frameIndex: 0,
    wallNowMs: 0,
    simPaused: false,
    renderPaused: false,
    opaqueCover: false,
  }
  const renderStepView = { alpha: 0, rawDt: 0, dt: 0, frameIndex: 0, wallNowMs: 0 }

  // Reusable internal tick outcome fields so `onLoopFrame` allocates zero objects per frame.
  let lastTickExecuted = false
  let lastTickSkipReason: 'frame-suspended' | null = null
  let lastTickRawDt = 0
  let lastTickDt = 0
  let lastTickFixedSteps = 0
  let lastTickRendered = false
  let lastTickAlpha = 0
  let lastTickSimPaused = false
  let lastTickRenderPaused = false

  let loopActive = false
  let rafHandle: number | null = null
  let lastLoopNowMs: number | null = null

  let teardownPromise: Promise<void> | null = null
  let teardownHookDepth = 0
  let bootCancelRequested = false
  let resolveBootCancel: (() => void) | null = null
  let bootRollbackPromise: Promise<void> | null = null
  let resolveBootRollback: (() => void) | null = null
  let rejectBootRollback: ((err: unknown) => void) | null = null
  const lifecycleAbort = new AbortController()

  let globalRegistration: ActiveGlobalRegistration | null = null
  let cleanedUpResources = false

  if (ownsHsm && clock.shared && !hsm.shared) {
    hsm.setShared(true)
  }

  const syncClockFromHsm = (): void => {
    const wantPaused = hsm.simPaused
    if (clock.paused !== wantPaused) clock.setPaused(wantPaused)
    const wantShared = hsm.shared
    if (clock.shared !== wantShared) clock.setShared(wantShared)
  }

  const cancelScheduledFrame = (): void => {
    if (rafHandle !== null && scheduler) {
      scheduler.cancelFrame(rafHandle)
      rafHandle = null
    }
    lastLoopNowMs = null
  }

  const scheduleNextFrame = (): void => {
    if (!loopActive || state !== 'running' || hsm.frameSuspended || !scheduler || rafHandle !== null) return
    rafHandle = scheduler.requestFrame(onLoopFrame)
  }

  const onLoopFrame = (nowMs: number): void => {
    rafHandle = null
    if (!loopActive || state !== 'running') return
    if (hsm.frameSuspended) {
      lastLoopNowMs = null
      return
    }
    const wallMs = Number.isFinite(nowMs) ? nowMs : (scheduler?.nowMs?.() ?? 0)
    const rawDtSec = lastLoopNowMs === null ? 0 : Math.max(0, (wallMs - lastLoopNowMs) / 1000)
    lastLoopNowMs = wallMs
    try {
      runTick(rawDtSec, wallMs)
    } catch (err) {
      loopActive = false
      cancelScheduledFrame()
      if (config.onError) {
        config.onError(err, 'frame-loop')
        return
      }
      throw err
    }
    scheduleNextFrame()
  }

  const hsmUnsub = hsm.subscribe(() => {
    // Always reconcile from live HSM state rather than the notification snapshot, which may be stale
    // if an earlier subscriber mutated pause reasons synchronously.
    syncClockFromHsm()
    if (loopActive) {
      if (hsm.frameSuspended) cancelScheduledFrame()
      else scheduleNextFrame()
    }
  })

  // Initial sync so clock reflects any pre-existing HSM pause reasons before boot.
  syncClockFromHsm()

  const releaseEngineResources = (): void => {
    if (cleanedUpResources) return
    cleanedUpResources = true
    loopActive = false
    cancelScheduledFrame()
    hsmUnsub()
    fixedHooks = []
    frameHooks = []
    renderHooks = []
    if (globalRegistration) {
      const reg = globalRegistration
      globalRegistration = null
      const idx = activeGlobalStack.indexOf(reg)
      if (idx >= 0) activeGlobalStack.splice(idx, 1)
      const fallback = activeGlobalStack[activeGlobalStack.length - 1] ?? baseActiveGlobals
      if (fallback) {
        if (getActiveAppHsm() === hsm) setActiveAppHsm(fallback.hsm)
        if (getActiveSimClock() === clock) setActiveSimClock(fallback.clock)
      }
      if (activeGlobalStack.length === 0) baseActiveGlobals = null
    }
    if (ownsHsm) hsm.destroy()
  }

  const createHookTeardownContext = (isHookActive: () => boolean): EngineContext<TServices> => {
    const scopedEngine: Engine<TServices> = {
      get state() { return state },
      get place() { return place },
      get hsm() { return hsm },
      get clock() { return clock },
      get weather() { return weather },
      get services() { return services },
      get plugins() { return registered.map((r) => r.plugin.id) },
      get frameIndex() { return frameIndex },
      get loopActive() { return loopActive },
      use,
      hasPlugin: engine.hasPlugin,
      boot,
      tick,
      start,
      stop,
      teardown: () => (isHookActive() ? Promise.resolve() : teardown()),
      snapshot,
    }
    return {
      engine: scopedEngine,
      place,
      hsm,
      clock,
      weather,
      services,
      signal: lifecycleAbort.signal,
      fixedDt,
      maxFixedSubsteps,
    }
  }

  const runReverseTeardown = async (): Promise<unknown[]> => {
    const errors: unknown[] = []
    const toTearDown = bootedPlugins.splice(0, bootedPlugins.length)
    for (let i = toTearDown.length - 1; i >= 0; i--) {
      const plugin = toTearDown[i]
      let hookActive = true
      const teardownCtx = createHookTeardownContext(() => hookActive)
      try {
        const teardownFn = plugin.teardown
        if (!teardownFn) continue
        teardownHookDepth++
        let maybePromise: void | Promise<void>
        try {
          maybePromise = teardownFn.call(plugin, teardownCtx)
        } finally {
          teardownHookDepth--
        }
        await maybePromise
      } catch (err) {
        errors.push(err)
      } finally {
        hookActive = false
      }
    }
    return errors
  }

  const ensureBootRollbackPromise = (): Promise<void> => {
    if (!bootRollbackPromise) {
      bootRollbackPromise = new Promise<void>((resolve, reject) => {
        resolveBootRollback = resolve
        rejectBootRollback = reject
      })
    }
    return bootRollbackPromise
  }

  const settleBootRollback = (errors: unknown[]): void => {
    teardownPromise = null
    if (!bootRollbackPromise) return
    const resolve = resolveBootRollback
    const reject = rejectBootRollback
    bootRollbackPromise = null
    resolveBootRollback = null
    rejectBootRollback = null
    if (errors.length === 1) reject?.(errors[0])
    else if (errors.length > 1) {
      reject?.(new AggregateError(errors, `Engine teardown during boot encountered ${errors.length} plugin error(s)`))
    } else {
      resolve?.()
    }
  }

  const use = (plugin: EnginePlugin<TServices>): Engine<TServices> => {
    if (state !== 'idle') {
      throw new Error(
        `engine.use("${plugin?.id ?? ''}"): cannot register plugins when engine state is "${state}"; register all plugins before calling engine.boot()`,
      )
    }
    if (!plugin || typeof plugin.id !== 'string' || plugin.id.trim().length === 0) {
      throw new Error('engine.use(): plugin.id must be a non-empty string')
    }
    if (registeredIds.has(plugin.id)) {
      throw new Error(`engine.use("${plugin.id}"): duplicate plugin id; each plugin must have a unique id`)
    }
    const order = plugin.order ?? 0
    if (!Number.isFinite(order)) {
      throw new Error(`engine.use("${plugin.id}"): plugin.order got ${String(order)}; expected a finite number`)
    }
    const requires = plugin.requires ? [...plugin.requires] : []
    for (const reqId of requires) {
      if (typeof reqId !== 'string' || reqId.trim().length === 0) {
        throw new Error(`engine.use("${plugin.id}"): plugin.requires contains an invalid empty dependency id`)
      }
      if (reqId === plugin.id) {
        throw new Error(`engine.use("${plugin.id}"): plugin cannot require itself`)
      }
    }
    registeredIds.add(plugin.id)
    registered.push({ plugin, order, regIndex: registered.length, requires })
    return engine
  }

  const boot = async (): Promise<void> => {
    if (state !== 'idle') {
      throw new Error(`engine.boot(): cannot boot engine in state "${state}" (expected "idle")`)
    }
    state = 'booting'
    bootCancelRequested = false

    // Establish cancellation signal before invoking any plugin hook so sync or re-entrant
    // teardown() calls inside boot hooks always cancel boot without deadlocking.
    const bootCancelSignal = new Promise<'cancelled'>((resolve) => {
      resolveBootCancel = () => resolve('cancelled')
    })

    const abortBoot = async (): Promise<never> => {
      if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()
      const rollbackErrors = await runReverseTeardown()
      state = 'stopped'
      try {
        releaseEngineResources()
      } catch (err) {
        rollbackErrors.push(err)
      }
      settleBootRollback(rollbackErrors)
      throw new Error('Engine boot aborted: teardown() was called during boot')
    }

    const failBoot = async (bootErr: unknown, contextLabel: string): Promise<never> => {
      if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()
      const rollbackErrors = await runReverseTeardown()
      state = bootCancelRequested ? 'stopped' : 'failed'
      try {
        releaseEngineResources()
      } catch (err) {
        rollbackErrors.push(err)
      }
      settleBootRollback(rollbackErrors)
      if (rollbackErrors.length > 0) {
        throw new AggregateError(
          [bootErr, ...rollbackErrors],
          `Engine boot failed in ${contextLabel} and encountered ${rollbackErrors.length} rollback teardown error(s)`,
        )
      }
      throw bootErr
    }

    try {
      let ordered: RegisteredPlugin<TServices>[]
      try {
        ordered = resolvePluginOrder(registered)
      } catch (err) {
        if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()
        state = 'failed'
        releaseEngineResources()
        settleBootRollback([])
        throw err
      }

      if (registerActiveGlobals) {
        if (activeGlobalStack.length === 0) {
          baseActiveGlobals = { hsm: getActiveAppHsm(), clock: getActiveSimClock() }
        }
        globalRegistration = { hsm, clock }
        activeGlobalStack.push(globalRegistration)
        setActiveAppHsm(hsm)
        setActiveSimClock(clock)
      }

      syncClockFromHsm()
      accumulator = 0
      fixedSimTime = clock.simTime

      for (let i = 0; i < ordered.length; i++) {
        if (bootCancelRequested) return await abortBoot()
        const plugin = ordered[i].plugin
        try {
          if (plugin.boot) {
            const maybePromise = plugin.boot(ctx)
            if (maybePromise && typeof (maybePromise as Promise<void>).then === 'function') {
              const hookPromise = Promise.resolve(maybePromise).then(() => 'done' as const)
              const outcome = await Promise.race([hookPromise, bootCancelSignal])
              if (outcome === 'cancelled' || bootCancelRequested) {
                // If an async boot hook completes after cancellation and acquired external resources,
                // invoke its teardown hook once so nothing leaks after engine shutdown.
                hookPromise.then(
                  () => {
                    Promise.resolve()
                      .then(async () => {
                        const teardownFn = plugin.teardown
                        if (!teardownFn) return
                        let hookActive = true
                        const lateCtx = createHookTeardownContext(() => hookActive)
                        teardownHookDepth++
                        let maybeLate: void | Promise<void>
                        try {
                          maybeLate = teardownFn.call(plugin, lateCtx)
                        } finally {
                          teardownHookDepth--
                        }
                        try {
                          await maybeLate
                        } finally {
                          hookActive = false
                        }
                      })
                      .catch((err) => {
                        console.warn(`create-engine: late teardown for cancelled plugin "${plugin.id}" failed`, err)
                      })
                  },
                  () => {
                    // Late rejection from an already-cancelled boot hook is intentionally discarded.
                  },
                )
                return await abortBoot()
              }
            } else if (bootCancelRequested) {
              // Synchronous boot hook returned cleanly after requesting teardown: include it in rollback.
              bootedPlugins.push(plugin)
              return await abortBoot()
            }
          }
          bootedPlugins.push(plugin)
        } catch (bootErr) {
          return await failBoot(bootErr, `plugin "${plugin.id}"`)
        }
      }

      if (bootCancelRequested) return await abortBoot()

      try {
        fixedHooks = []
        frameHooks = []
        renderHooks = []
        for (let i = 0; i < ordered.length; i++) {
          const p = ordered[i].plugin
          const fixedFn = p.fixedUpdate
          const frameFn = p.frame
          const renderFn = p.render
          if (fixedFn) fixedHooks.push(fixedFn.bind(p))
          if (frameFn) frameHooks.push(frameFn.bind(p))
          if (renderFn) renderHooks.push(renderFn.bind(p))
        }
      } catch (hookErr) {
        return await failBoot(hookErr, 'hook binding')
      }

      if (bootCancelRequested) return await abortBoot()

      state = 'running'
    } finally {
      resolveBootCancel = null
    }
  }

  const runTick = (rawDtSec: number, wallNowMs?: number): void => {
    if (state !== 'running') {
      throw new Error(`engine.tick(): engine must be in state "running" (current state: "${state}"). Call await engine.boot() first.`)
    }
    syncClockFromHsm()

    if (hsm.frameSuspended) {
      lastTickExecuted = false
      lastTickSkipReason = 'frame-suspended'
      lastTickRawDt = 0
      lastTickDt = 0
      lastTickFixedSteps = 0
      lastTickRendered = false
      lastTickAlpha = Math.min(1, Math.max(0, accumulator / fixedDt))
      lastTickSimPaused = true
      lastTickRenderPaused = true
      return
    }

    const dt = clock.step(rawDtSec, wallNowMs)
    const rawDt = clock.rawDt
    let simPaused = hsm.simPaused
    frameIndex++

    let executedSubsteps = 0
    if (!simPaused && dt > 0) {
      accumulator += dt
      const maxAccum = fixedDt * maxFixedSubsteps
      if (accumulator > maxAccum) accumulator = maxAccum
      const plannedSteps = Math.min(maxFixedSubsteps, Math.floor(accumulator / fixedDt))

      if (plannedSteps > 0) {
        fixedStepView.fixedDt = fixedDt
        fixedStepView.stepCount = plannedSteps
        try {
          for (let s = 0; s < plannedSteps; s++) {
            syncClockFromHsm()
            if (state !== 'running' || hsm.frameSuspended || hsm.simPaused) {
              simPaused = true
              break
            }
            accumulator = Math.max(0, accumulator - fixedDt)
            fixedSimTime += fixedDt
            fixedStepView.simTime = fixedSimTime
            fixedStepView.stepIndex = s
            executedSubsteps++
            for (let i = 0; i < fixedHooks.length; i++) {
              if (state !== 'running' || hsm.frameSuspended) break
              fixedHooks[i](ctx, fixedStepView)
            }
            if (state !== 'running' || hsm.frameSuspended) break
          }
        } catch (err) {
          // Drop unconsumed accumulated time when a fixed hook throws so subsequent ticks never replay an interrupted burst.
          accumulator = 0
          throw err
        }
      }
    }

    const alpha = Math.min(1, Math.max(0, accumulator / fixedDt))

    syncClockFromHsm()
    if (state !== 'running' || hsm.frameSuspended) {
      lastTickExecuted = executedSubsteps > 0
      lastTickSkipReason = hsm.frameSuspended ? 'frame-suspended' : null
      lastTickRawDt = rawDt
      lastTickDt = dt
      lastTickFixedSteps = executedSubsteps
      lastTickRendered = false
      lastTickAlpha = alpha
      lastTickSimPaused = hsm.simPaused
      lastTickRenderPaused = true
      return
    }

    simPaused = hsm.simPaused
    const renderPaused = hsm.renderPaused
    const opaqueCover = hsm.opaqueCover

    const resolvedWallNowMs =
      wallNowMs !== undefined && Number.isFinite(wallNowMs)
        ? wallNowMs
        : (scheduler?.nowMs?.() ?? (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now()))
    frameStepView.rawDt = rawDt
    frameStepView.dt = dt
    frameStepView.alpha = alpha
    frameStepView.simTime = clock.simTime
    frameStepView.worldTime = clock.worldTime
    frameStepView.fixedSteps = executedSubsteps
    frameStepView.frameIndex = frameIndex
    frameStepView.wallNowMs = resolvedWallNowMs
    frameStepView.simPaused = simPaused
    frameStepView.renderPaused = renderPaused
    frameStepView.opaqueCover = opaqueCover
    for (let i = 0; i < frameHooks.length; i++) {
      if (state !== 'running' || hsm.frameSuspended) break
      frameHooks[i](ctx, frameStepView)
    }

    const renderBlocked = state !== 'running' || hsm.renderPaused || hsm.opaqueCover || hsm.frameSuspended
    const shouldRender = !renderBlocked
    if (shouldRender) {
      renderStepView.alpha = alpha
      renderStepView.rawDt = rawDt
      renderStepView.dt = dt
      renderStepView.frameIndex = frameIndex
      renderStepView.wallNowMs = resolvedWallNowMs
      for (let i = 0; i < renderHooks.length; i++) {
        if (state !== 'running' || hsm.frameSuspended) break
        renderHooks[i](ctx, renderStepView)
      }
    }

    lastTickExecuted = true
    lastTickSkipReason = null
    lastTickRawDt = rawDt
    lastTickDt = dt
    lastTickFixedSteps = executedSubsteps
    lastTickRendered = shouldRender
    lastTickAlpha = alpha
    lastTickSimPaused = hsm.simPaused
    lastTickRenderPaused = renderBlocked
  }

  const tick = (rawDtSec: number, wallNowMs?: number): EngineTickResult => {
    runTick(rawDtSec, wallNowMs)
    return {
      executed: lastTickExecuted,
      skipReason: lastTickSkipReason,
      frameIndex,
      rawDt: lastTickRawDt,
      dt: lastTickDt,
      fixedSteps: lastTickFixedSteps,
      rendered: lastTickRendered,
      alpha: lastTickAlpha,
      simPaused: lastTickSimPaused,
      renderPaused: lastTickRenderPaused,
    }
  }

  const start = (): void => {
    if (state !== 'running') {
      throw new Error(`engine.start(): engine must be in state "running" (current state: "${state}"). Call await engine.boot() first.`)
    }
    if (!scheduler) {
      throw new Error('engine.start(): no frame scheduler available in this environment; pass config.scheduler or drive ticks with engine.tick(dt)')
    }
    if (loopActive) return
    loopActive = true
    lastLoopNowMs = null
    scheduleNextFrame()
  }

  const stop = (): void => {
    if (!loopActive && rafHandle === null) return
    loopActive = false
    cancelScheduledFrame()
  }

  const teardown = (): Promise<void> => {
    if (state === 'stopped') return Promise.resolve()
    // Re-entrant teardown() called synchronously from inside an active plugin teardown hook
    // returns immediately without deadlocking or prematurely releasing remaining plugins.
    if (teardownHookDepth > 0) return Promise.resolve()
    if (teardownPromise) return teardownPromise

    loopActive = false
    cancelScheduledFrame()

    if (state === 'booting') {
      bootCancelRequested = true
      const shared = ensureBootRollbackPromise()
      teardownPromise = shared
      if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()
      resolveBootCancel?.()
      return shared
    }

    if (state === 'idle' || state === 'failed') {
      state = 'stopped'
      if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()
      releaseEngineResources()
      return Promise.resolve()
    }

    state = 'stopping'
    // Publish `teardownPromise` before aborting `ctx.signal` or invoking plugin cleanup so
    // abort listeners and concurrent callers always observe the same in-flight shutdown.
    let resolveTd!: () => void
    let rejectTd!: (err: unknown) => void
    const shared = new Promise<void>((resolve, reject) => {
      resolveTd = resolve
      rejectTd = reject
    })
    teardownPromise = shared
    if (!lifecycleAbort.signal.aborted) lifecycleAbort.abort()

    void (async () => {
      let errors: unknown[] = []
      try {
        errors = await runReverseTeardown()
      } catch (err) {
        errors.push(err)
      }
      state = 'stopped'
      try {
        releaseEngineResources()
      } catch (err) {
        errors.push(err)
      } finally {
        teardownPromise = null
      }
      if (errors.length === 1) rejectTd(errors[0])
      else if (errors.length > 1) {
        rejectTd(new AggregateError(errors, `Engine teardown encountered ${errors.length} error(s)`))
      } else {
        resolveTd()
      }
    })()

    return shared
  }

  const snapshot = (): EngineSnapshot => ({
    state,
    placeId: place?.id ?? null,
    plugins: registered.map((r) => r.plugin.id),
    bootedPlugins: bootedPlugins.map((p) => p.id),
    frameIndex,
    accumulator,
    fixedDt,
    loopActive,
    hsm: hsm.snapshot(),
    clock: clock.snapshot(),
  })

  const engine: Engine<TServices> = {
    get state() { return state },
    get place() { return place },
    get hsm() { return hsm },
    get clock() { return clock },
    get weather() { return weather },
    get services() { return services },
    get plugins() { return registered.map((r) => r.plugin.id) },
    get frameIndex() { return frameIndex },
    get loopActive() { return loopActive },
    use,
    hasPlugin: (id: string) => registeredIds.has(id),
    boot,
    tick,
    start,
    stop,
    teardown,
    snapshot,
  }

  const ctx: EngineContext<TServices> = {
    engine,
    place,
    hsm,
    clock,
    weather,
    services,
    signal: lifecycleAbort.signal,
    fixedDt,
    maxFixedSubsteps,
  }

  return engine
}
