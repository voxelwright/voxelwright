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
  setActiveAppHsm,
  type AppHsm,
  type AppHsmOptions,
  type AppHsmSnapshot,
} from './app-hsm.ts'
import {
  createSimClock,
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
  /** Total fixed substeps executed in the current tick. */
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
}

export interface EngineTickResult {
  /** False when `hsm.frameSuspended` is active (App Shell suspended or GPU lost). */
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
  /** Called once during `engine.teardown()` (or boot rollback) in reverse boot order. */
  readonly teardown?: (ctx: EngineContext<TServices>) => void | Promise<void>
}

export interface EngineConfig<TServices extends Record<string, unknown> = Record<string, unknown>> {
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
  /** Optional registry used to resolve `place.weather.kind === 'custom'` adapters. */
  readonly weatherRegistry?: WeatherAdapterRegistry
  /** Typed shared services bag exposed on `ctx.services` and `engine.services`. */
  readonly services?: TServices
  /** Injectable rAF scheduler for `start()` / `stop()` (defaults to browser `requestAnimationFrame`). */
  readonly scheduler?: EngineFrameScheduler | null
  /** When true, registers `hsm` and `clock` as active page singletons on `boot()` (default `false`). */
  readonly registerActiveGlobals?: boolean
  /** Error handler invoked if a `start()` frame loop callback throws (stops the loop; never swallows). */
  readonly onError?: (err: unknown, phase: 'frame-loop') => void
}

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
  /** Starts the frame scheduler loop (auto-suspends while `hsm.frameSuspended`). */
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
  config: EngineConfig<TServices> = {},
): Engine<TServices> {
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
        if (config.weatherRegistry) {
          const found = config.weatherRegistry.get(place.weather.adapterId)
          if (!found) {
            throw new Error(
              `createEngine: weather adapter "${place.weather.adapterId}" required by place "${place.id}" is not registered in config.weatherRegistry (registered: ${config.weatherRegistry.list().join(', ') || 'none'})`,
            )
          }
          weather = found
        }
        break
      }
      case 'http-observation':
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

  // Pre-compiled dense hook lists populated at `boot()` for zero-allocation ticks.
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
    simPaused: false,
    renderPaused: false,
    opaqueCover: false,
  }
  const renderStepView = { alpha: 0, rawDt: 0, dt: 0, frameIndex: 0 }

  let loopActive = false
  let rafHandle: number | null = null
  let lastLoopNowMs: number | null = null
  let teardownPromise: Promise<void> | null = null
  let teardownRequestedDuringBoot = false
  let bootTeardownErrors: unknown[] = []
  let activeBootPromise: Promise<void> | null = null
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
      tick(rawDtSec, wallMs)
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

  const hsmUnsub = hsm.subscribe((snap) => {
    if (clock.paused !== snap.pause.simPaused) clock.setPaused(snap.pause.simPaused)
    if (clock.shared !== snap.pause.shared) clock.setShared(snap.pause.shared)
    if (loopActive) {
      if (snap.pause.frameSuspended) cancelScheduledFrame()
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
    if (ownsHsm) hsm.destroy()
  }

  const runReverseTeardown = async (): Promise<unknown[]> => {
    const errors: unknown[] = []
    const toTearDown = bootedPlugins.splice(0, bootedPlugins.length)
    for (let i = toTearDown.length - 1; i >= 0; i--) {
      const plugin = toTearDown[i]
      if (!plugin.teardown) continue
      try {
        await plugin.teardown(ctx)
      } catch (err) {
        errors.push(err)
      }
    }
    return errors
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
    teardownRequestedDuringBoot = false

    const doBoot = async (): Promise<void> => {
      let ordered: RegisteredPlugin<TServices>[]
      try {
        ordered = resolvePluginOrder(registered)
      } catch (err) {
        state = 'failed'
        releaseEngineResources()
        throw err
      }

      if (registerActiveGlobals) {
        setActiveAppHsm(hsm)
        setActiveSimClock(clock)
      }

      syncClockFromHsm()
      accumulator = 0
      fixedSimTime = clock.simTime

      for (let i = 0; i < ordered.length; i++) {
        if (teardownRequestedDuringBoot) {
          bootTeardownErrors = await runReverseTeardown()
          state = 'stopped'
          releaseEngineResources()
          throw new Error('Engine boot aborted: teardown() was called during boot')
        }
        const plugin = ordered[i].plugin
        try {
          if (plugin.boot) await plugin.boot(ctx)
          bootedPlugins.push(plugin)
        } catch (bootErr) {
          const rollbackErrors = await runReverseTeardown()
          bootTeardownErrors = rollbackErrors
          state = teardownRequestedDuringBoot ? 'stopped' : 'failed'
          releaseEngineResources()
          if (rollbackErrors.length > 0) {
            throw new AggregateError(
              [bootErr, ...rollbackErrors],
              `Engine boot failed in plugin "${plugin.id}" and encountered ${rollbackErrors.length} rollback teardown error(s)`,
            )
          }
          throw bootErr
        }
      }

      if (teardownRequestedDuringBoot) {
        bootTeardownErrors = await runReverseTeardown()
        state = 'stopped'
        releaseEngineResources()
        throw new Error('Engine boot aborted: teardown() was called during boot')
      }

      fixedHooks = []
      frameHooks = []
      renderHooks = []
      for (let i = 0; i < ordered.length; i++) {
        const p = ordered[i].plugin
        if (p.fixedUpdate) fixedHooks.push(p.fixedUpdate)
        if (p.frame) frameHooks.push(p.frame)
        if (p.render) renderHooks.push(p.render)
      }

      state = 'running'
    }

    activeBootPromise = doBoot()
    try {
      await activeBootPromise
    } finally {
      activeBootPromise = null
    }
  }

  const tick = (rawDtSec: number, wallNowMs?: number): EngineTickResult => {
    if (state !== 'running') {
      throw new Error(`engine.tick(): engine must be in state "running" (current state: "${state}"). Call await engine.boot() first.`)
    }
    syncClockFromHsm()

    if (hsm.frameSuspended) {
      return {
        executed: false,
        skipReason: 'frame-suspended',
        frameIndex,
        rawDt: 0,
        dt: 0,
        fixedSteps: 0,
        rendered: false,
        alpha: fixedDt > 0 ? Math.min(1, Math.max(0, accumulator / fixedDt)) : 0,
        simPaused: true,
        renderPaused: true,
      }
    }

    const dt = clock.step(rawDtSec, wallNowMs)
    const rawDt = clock.rawDt
    const simPaused = hsm.simPaused
    const renderPaused = hsm.renderPaused
    const opaqueCover = hsm.opaqueCover
    frameIndex++

    let stepCount = 0
    if (!simPaused && dt > 0) {
      accumulator += dt
      const maxAccum = fixedDt * maxFixedSubsteps
      if (accumulator > maxAccum) accumulator = maxAccum
      stepCount = Math.floor(accumulator / fixedDt)
      if (stepCount > maxFixedSubsteps) stepCount = maxFixedSubsteps

      if (stepCount > 0) {
        fixedStepView.fixedDt = fixedDt
        fixedStepView.stepCount = stepCount
        for (let s = 0; s < stepCount; s++) {
          fixedSimTime += fixedDt
          fixedStepView.simTime = fixedSimTime
          fixedStepView.stepIndex = s
          for (let i = 0; i < fixedHooks.length; i++) {
            fixedHooks[i](ctx, fixedStepView)
          }
        }
        accumulator -= stepCount * fixedDt
        if (accumulator < 0) accumulator = 0
      }
    }

    const alpha = Math.min(1, Math.max(0, accumulator / fixedDt))

    frameStepView.rawDt = rawDt
    frameStepView.dt = dt
    frameStepView.alpha = alpha
    frameStepView.simTime = clock.simTime
    frameStepView.worldTime = clock.worldTime
    frameStepView.fixedSteps = stepCount
    frameStepView.frameIndex = frameIndex
    frameStepView.simPaused = simPaused
    frameStepView.renderPaused = renderPaused
    frameStepView.opaqueCover = opaqueCover
    for (let i = 0; i < frameHooks.length; i++) {
      frameHooks[i](ctx, frameStepView)
    }

    const renderBlocked = hsm.renderPaused || hsm.opaqueCover || hsm.frameSuspended
    const shouldRender = !renderBlocked
    if (shouldRender) {
      renderStepView.alpha = alpha
      renderStepView.rawDt = rawDt
      renderStepView.dt = dt
      renderStepView.frameIndex = frameIndex
      for (let i = 0; i < renderHooks.length; i++) {
        renderHooks[i](ctx, renderStepView)
      }
    }

    return {
      executed: true,
      skipReason: null,
      frameIndex,
      rawDt,
      dt,
      fixedSteps: stepCount,
      rendered: shouldRender,
      alpha,
      simPaused,
      renderPaused: renderBlocked,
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

  const teardown = async (): Promise<void> => {
    if (state === 'stopped') return
    if (teardownPromise) return teardownPromise

    loopActive = false
    cancelScheduledFrame()

    if (state === 'booting' && activeBootPromise) {
      teardownRequestedDuringBoot = true
      teardownPromise = activeBootPromise.then(
        () => undefined,
        () => undefined,
      )
      let errors: unknown[] = []
      try {
        await teardownPromise
        errors = bootTeardownErrors
        bootTeardownErrors = []
      } finally {
        teardownPromise = null
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) {
        throw new AggregateError(errors, `Engine teardown during boot encountered ${errors.length} plugin error(s)`)
      }
      return
    }

    if (state === 'idle' || state === 'failed') {
      state = 'stopped'
      releaseEngineResources()
      return
    }

    state = 'stopping'
    teardownPromise = (async () => {
      let errors: unknown[] = []
      try {
        errors = await runReverseTeardown()
      } finally {
        state = 'stopped'
        releaseEngineResources()
        teardownPromise = null
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) {
        throw new AggregateError(errors, `Engine teardown encountered ${errors.length} plugin error(s)`)
      }
    })()

    return teardownPromise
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
    fixedDt,
    maxFixedSubsteps,
  }

  return engine
}
