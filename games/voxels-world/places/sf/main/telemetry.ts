// Black-box gameplay flight recorder, passive anomaly watchers, F8 / /bug feedback UI, and scenario harness wiring (#64, #255).
import { behind } from './behind-loader.ts'
import type { Gpu } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import { projectCell } from '../bay.ts'
import { ON as BAY_ON, bootCoreURL, tally, where } from '../../../../../engine/page/bay.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { ball, type Edit } from '../../../../../engine/page/edits.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { FeedbackUi } from '../../../../../engine/page/feedback.ts'
import { fineCoreStatus } from '../../../../../engine/page/fine-core.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import { getLatePipelineCompiles, getPipelineRegistrySnapshot, onLatePipelineCompile, onPipelineFirstUse } from '../../../../../engine/page/pipeline-registry.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { car as carFn, fineCar as fineCarFn, Living, Thing } from '../../../../../engine/page/living.ts'
import { houseStats } from '../../../../../engine/page/whole-houses.ts'
import { landmarkLamps } from '../../../../../engine/page/landmark-lamps.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { MapSystem } from '../../../../../engine/page/minimap.ts'
import type { Answer, Ask } from '../../../../../engine/page/mover.ts'
import type { QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { Me } from '../../../../../engine/page/person.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { GovernorFacts, Recorder, ResolutionFacts, WorkerFailureInfo } from '../../../../../engine/page/recorder.ts'
import type { ScenarioEngine, ScenariosApi, ScenarioState } from '../../../../../engine/page/scenarios.ts'
import type { shots as shotsFn } from '../../../../../engine/page/shots.ts'
import type { SocialController } from '../../../../../engine/page/social.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { Stunts } from '../../../../../engine/page/stunts.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { Core } from '../../../../../engine/page/main/types.ts'

import type { CompatHarness } from './compat-global.ts'
import { coreDroppedWithin } from '../../../../../engine/page/core-dropped.ts'

/**
 * Pacing and graphics facts read by the flight recorder from the compatibility facade / runtime services:
 * `perf.rate` is a plain getter, read every frame; `governor` and `graphics.resolution` build snapshots only on report.
 */
interface EnginePacingFacts {
  perf?: { readonly rate?: number }
  governor?: GovernorFacts
  graphics?: { readonly resolution?: ResolutionFacts }
}

export interface TelemetryLosses {
  movers: number
  shadows: number
  smoothers: number
  moverFailure: WorkerFailureInfo | null
  shadowReason: string
  smootherReason: string
}

export interface TelemetryFrameState {
  frameMs: number
  gpuMs: number
  totalGpuMs?: number
  cpuMs: number
  workCpuMs: number
  presentWaitMs: number
  scale: number
  bodies: number
  burning: number
  resting: boolean
  paused: boolean
  asleepUnsupported: NonNullable<Answer['asleepUnsupported']> | null
}

export interface TelemetryMoverState {
  ticking: boolean
  tickSentAt: number
  waiting: number
  wasmBytes: number
}

export interface TelemetryDeps {
  query: URLSearchParams
  report: Report
  gpu: Gpu
  controls: Input
  over: Hud
  pose: Pose
  view: () => View
  march: Marcher
  me: Me
  alive: Living
  world: World
  folkClock: { now(): number }
  core: Core
  getInner: () => Core
  spent: Record<string, number>
  debris: Crumbs
  smoke: Puffs
  marine: Fog
  first: First | null
  afterDissolve: Promise<void>
  firstPicture: Promise<void>
  scenarioAsked: string
  stuntHud: Stunts
  car: typeof carFn
  fineCar: typeof fineCarFn
  tempo: { rate: number }
  streaks: ReturnType<typeof shotsFn>
  summonCarNow: () => Promise<Thing | null>
  carWheels: Wheels
  smoothing: Map<Born, Piece[]>
  carplay: CarPlayFeature
  mover: { postMessage(ask: Ask): void }
  make: (edit: Edit, at: [number, number, number]) => void
  strike: (at: readonly [number, number, number], radius?: number, spark?: boolean) => void
  cut: (at?: readonly number[], radius?: number) => Promise<unknown>
  reset: () => Promise<void>
  force: number
  sparks: boolean
  loose: () => number
  firstStill: () => boolean
  isMenuPaused: () => boolean
  getFov: () => number
  getStreetLife: () => Street | null
  getSocial: () => SocialController | null
  getMapSys: () => MapSystem | null
  getSettingsOpen: () => boolean
  getResetInProgress: () => boolean
  getHour: () => number | null
  getActiveTier: () => QualityTier
  getLosses: () => TelemetryLosses
  getFrameState: () => TelemetryFrameState
  getGpuPassMs?: () => GpuPassBreakdown
  getDevice?: () => GPUDevice
  getMoverState: () => TelemetryMoverState
  getInvisibleHit?: () => number
  wake: () => void
  onTelemetryReady?: (recorder: Recorder, feedback: FeedbackUi) => void
  getPlayHudMode?: () => string | null
  compat: CompatHarness
}

export interface TelemetrySystem {
  readonly recorder: Recorder | null
  readonly feedback: FeedbackUi | null
  readonly ready: Promise<void>
  ensureTelemetry(): Promise<void>
  rebindDevice(nextDevice: GPUDevice): void
  loadScenarios(): Promise<ScenariosApi>
}

export function createTelemetrySystem(deps: TelemetryDeps): TelemetrySystem {
  const {
    query, report, gpu, controls, over, pose, view, march, me, alive, world,
    folkClock, core, spent, debris, smoke, marine, first, afterDissolve,
    firstPicture, scenarioAsked, stuntHud, car, fineCar, tempo, streaks,
    summonCarNow, carWheels, smoothing, carplay, mover, make, strike, cut,
    reset, force, sparks, loose, firstStill, isMenuPaused,
  } = deps

  const activeDevice = (): GPUDevice => deps.getDevice?.() ?? gpu.device
  // Device recovery has its own pipeline registry, but does not restart the session loader.
  const bootDevice = activeDevice()
  const enginePacing = (): EnginePacingFacts => deps.compat.target as EnginePacingFacts
  let telemetry: Recorder | null = null
  let feedback: FeedbackUi | null = null
  let telemetryPromise: Promise<void> | null = null
  let unsubscribeLate: (() => void) | null = null
  let unsubscribeFirstUse: (() => void) | null = null
  // `cold_draw` reaches the crash box at once, so a tab that dies at a first use names it (#1658).
  const emitFirstUse = (pipeline: string) => { telemetry?.event('cold_draw', { pipeline }) }
  const emitLate = (ev: ReturnType<typeof getLatePipelineCompiles>[number]) => {
    telemetry?.event('latePipelineCompile', {
      label: ev.label,
      shaderId: ev.shaderId,
      overrideMask: ev.overrideMask,
      compileMs: ev.compileMs,
      elapsedSec: ev.elapsedSec,
      mode: ev.mode,
      warmPhase: ev.warmPhase,
      kind: ev.kind,
      sync: ev.sync,
    })
  }
  const bindLateListener = (dev: GPUDevice) => {
    unsubscribeLate?.()
    for (const prev of getLatePipelineCompiles(dev)) emitLate(prev)
    unsubscribeLate = onLatePipelineCompile(dev, emitLate)
    unsubscribeFirstUse?.()
    unsubscribeFirstUse = onPipelineFirstUse(dev, emitFirstUse)
  }

  const ensureTelemetry = (): Promise<void> => (telemetryPromise ??= Promise.all([import('../../../../../engine/page/recorder.ts'), import('../../../../../engine/page/feedback.ts'), import('../../../../../engine/page/core-meta.ts')]).then(([{ createRecorder }, { feedbackUi }, { loadCoreBuild }]) => {
    telemetry = createRecorder({
      projectCell,
      build: LOCAL?.commit ? `city-4@${LOCAL.commit}` : 'city-4',
      localRealm: LOCAL?.id ?? null,
      bay: BAY_ON,
      env: () => report.env,
      release: () => (BAY_ON ? where().then((s) => s.release, () => null) : Promise.resolve(null)),
      // A shared page compiles the server's pinned build (`?v=`), not the file on disk now.
      coreBuild: () => loadCoreBuild(bootCoreURL),
      gpuFaults: () => gpu.faults,
      input: controls,
      pose,
      fov: () => deps.getFov(),
      view,
      march,
      me,
      alive,
      street: () => deps.getStreetLife(),
      worldStats: () => world.stats,
      mended: () => {
        const m = deps.getLosses()
        return {
          movers: m.movers,
          makers: world.stats.crashed,
          shadows: m.shadows,
          smoothers: m.smoothers,
          makerFailure: world.stats.lastFailure,
          moverFailure: m.moverFailure,
          ...(m.shadowReason ? { shadowReason: m.shadowReason } : {}),
          ...(m.smootherReason ? { smootherReason: m.smootherReason } : {}),
        }
      },
      tileFails: () => tally.failed,
      tileLastError: () => tally.lastError,
      perf: () => {
        const p = deps.getFrameState()
        const mapSys = deps.getMapSys()
        // 0 is every refresh: no target is given, and the recorder judges against 60.
        const rate = enginePacing()?.perf?.rate
        const dropped = coreDroppedWithin(Math.min(Math.max(p.frameMs, 100), 1000))
        const droppedPart = dropped > 0 ? { droppedSeconds: dropped } : {}
        return {
          frameMs: p.frameMs,
          gpuMs: p.gpuMs,
          ...(p.totalGpuMs !== undefined ? { totalGpuMs: p.totalGpuMs } : {}),
          cpuMs: p.cpuMs,
          targetFps: typeof rate === 'number' && rate > 0 ? rate : undefined,
          workCpuMs: p.workCpuMs,
          presentWaitMs: p.presentWaitMs,
          scale: p.scale,
          bodies: p.bodies,
          loose: loose(),
          burning: p.burning,
          resting: p.resting,
          paused: p.paused || isMenuPaused(),
          mapOpen: !!mapSys?.opaque,
          firstStill: firstStill(),
          asleepUnsupported: p.asleepUnsupported,
          ...droppedPart,
        }
      },
      settings: () => ({
        hour: deps.getHour(),
        rain: march.rain,
        fog: marine.strength,
        graphics: deps.getActiveTier(),
        hud: deps.getPlayHudMode?.() ?? null,
      }),
      governor: () => enginePacing()?.governor ?? null,
      resolution: () => enginePacing()?.graphics?.resolution ?? null,
      gpuPassMs: () => deps.getGpuPassMs?.() ?? null,
      pipelineRegistry: () => {
        const boot = getPipelineRegistrySnapshot(bootDevice)
        const cur = activeDevice()
        if (cur === bootDevice) return boot
        // Keep loader-dismissal metrics from bootDevice, while combining play compiles from any post-recovery device (#1658/#1924).
        const live = getPipelineRegistrySnapshot(cur)
        return {
          ...boot,
          playCompilesStarted: boot.playCompilesStarted + live.playCompilesStarted,
          playCompilesPending: boot.playCompilesPending + live.playCompilesPending,
          playCompileLabels: [...boot.playCompileLabels, ...live.playCompileLabels].slice(0, 64),
        }
      },
      latePipelineCompiles: () => getLatePipelineCompiles(activeDevice()),
      latePipelineCompileCount: () => getPipelineRegistrySnapshot(activeDevice()).latePipelineCompiles,
      pageWasmBytes: () => core.memory.buffer.byteLength,
      clock: () => folkClock.now(),
      groundAt: (x, z) => core.ground_at(x, z),
      tunnelY: (x, z) => core.bay_tunnel_y?.(Math.round(x), Math.round(z)) ?? -1_000_000_000,
      topAt: (x, z) => core.top_at(x, z),
      worldKind: (x, y, z) => core.world_kind(x, y, z),
      whereLabel: () => document.getElementById('where')?.firstElementChild?.textContent?.trim() ?? '',
      diagnostics: () => {
        const m = deps.getMoverState()
        const p = deps.getFrameState()
        return {
          tiles: { ...tally },
          mover: {
            ticking: m.ticking,
            waitMs: m.ticking && m.tickSentAt > 0 ? Math.round(performance.now() - m.tickSentAt) : 0,
            bodies: p.bodies,
            waiting: m.waiting,
            wasmBytes: m.wasmBytes,
          },
          workers: {
            ...world.workerHealth(),
            crashed: world.stats.crashed,
            lacking: world.stats.lacking,
            lateSectorInFrustum: world.stats.lateSectorInFrustum,
            invisibleHit: deps.getInvisibleHit?.() ?? 0,
            lastFailure: world.stats.lastFailure,
          },
          gpu: gpu.ledger.snapshot(),
          fineCore: fineCoreStatus(),
          spent: Object.fromEntries(Object.entries(spent).map(([k, v]) => [k, Math.round(v * 10) / 10])),
          notes: report.notes.slice(-20),
          paged: world.pagedHealth() as Record<string, unknown> | null,
        }
      },
      crashState: () => {
        const g = gpu.ledger.snapshot()
        const m = deps.getMoverState()
        return {
          settingsOpen: deps.getSettingsOpen(),
          feedbackOpen: feedback?.isOpen ?? false,
          debris: debris.live,
          smokeGrids: smoke.smokeGrid ? 1 : 0,
          smokeCells: smoke.smokeGrid?.activeCount ?? 0,
          pageWasm: core.memory.buffer.byteLength,
          moverWasm: m.wasmBytes,
          makerWasm: world.workerHealth().wasmBytes,
          pagedWasm: world.pagedHealth()?.workerBytes ?? 0,
          gpu: {
            bufferBytes: g.bufferBytes,
            textureBytes: g.textureBytes,
            totalBytes: g.totalBytes,
            buffers: g.buffers,
            textures: g.textures,
            peakBytes: g.peakBytes,
          },
        }
      },
      onUncleanExit: ({ breadcrumb, reported }) => {
        // Background tab reclamation by iOS/Android is expected OS behavior, not a foreground crash toast (#1733).
        if (breadcrumb.hidden && !breadcrumb.lost) return
        // (How to send one, said where it is: F8 on a keyboard, Settings' Report… anywhere. #385)
        const how = matchMedia('(pointer: coarse)').matches ? 'Settings → Report…' : 'F8, or Settings → Report…'
        const msg = reported
          ? 'The last session ended suddenly — we sent a note so we can fix it.'
          : `The last session ended suddenly — a note is ready if you send a report (${how}).`
        if (first && !first.engaged) {
          let shown = false
          first.during(() => () => { if (!shown) { shown = true; over.notice(msg, 6000) } })
        }
        over.notice(msg, 6000)
      },
      endpointBase: !LOCAL || query.get('telemetry') === '1' ? '' : null,
      feedbackEndpoint: query.get('telemetry') === '0' ? null : (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:') ? '/api/feedback' : null),
    })
    feedback = feedbackUi({ hud: over, input: controls, recorder: telemetry })
    // A stalled, reopened or halted paged world names itself in the trace (#1658/#1924).
    world.onPagedEvent = (e) => {
      report.notes.push(`${(performance.now() / 1000).toFixed(1)} s: paged ${e.kind}: ${e.reason.slice(0, 160)}`)
      telemetry?.recordPaged(e)
    }
    bindLateListener(activeDevice())
    deps.onTelemetryReady?.(telemetry, feedback)
  }).catch((e: unknown) => { telemetryPromise = null; console.warn('telemetry init failed:', e) }))

  let ready: Promise<void>
  if (!LOCAL || query.get('telemetry') === '1') {
    ready = ensureTelemetry()
  } else {
    void behind('telemetry', afterDissolve.then(() => ensureTelemetry()))
    ready = Promise.resolve()
  }

  // Living things, on a line of their own: every lane adds to the compatibility facade.
  deps.compat.define({
    get social() { return deps.getSocial() },
    get recorder() { return telemetry },
    get feedback() { return feedback },
    get map() { return deps.getMapSys() },
  })
  deps.compat.attach({
    alive,
    stunts: stuntHud,
    car,
    fineCar,
    me,
    tempo,
    shots: streaks,
    summonCar: summonCarNow,
    wheels: carWheels,
    smoothing: () => smoothing.size,
    gpuLedger: () => gpu.ledger.snapshot(),
    pipelineRegistry: () => getPipelineRegistrySnapshot(activeDevice()),
    latePipelineCompiles: () => getLatePipelineCompiles(activeDevice()),
    houseStats: () => ({ ...houseStats(deps.getInner()), warmBuilds: landmarkLamps.builds, warmBuildMs: landmarkLamps.buildMs }),
    coreMem: () => {
      const inner = deps.getInner()
      return typeof inner.core_mem_stat === 'function'
        ? {
            packs: inner.core_mem_stat(0),
            packsBytes: inner.core_mem_stat(1),
            editsScratchBytes: inner.core_mem_stat(2),
            groundEditsBytes: inner.core_mem_stat(3),
            groundBitsSectors: inner.core_mem_stat(4),
            groundKeptCells: inner.core_mem_stat(5),
            groundTotalSectors: inner.core_mem_stat(6),
            fineBufBytes: inner.core_mem_stat(7),
            navBytes: inner.core_mem_stat(20),
            wasmBytes: inner.memory.buffer.byteLength,
          }
        : null
    },
    bridgeY: (x: number, z: number, layer = 1) => core.bay_bridge_y?.(Math.round(x), Math.round(z), layer) ?? -1_000_000_000,
    tunnelY: (x: number, z: number) => core.bay_tunnel_y?.(Math.round(x), Math.round(z)) ?? -1_000_000_000,
    set: (at: [number, number, number], radius: number, kind: number) => {
      if (deps.getResetInProgress()) return
      telemetry?.edit({ op: 'set', at, radius, kind })
      make(ball(at[0], at[1], at[2], radius, kind), at)
    },
    replayEdit: (e: { op: string; at?: [number, number, number]; radius?: number; spark?: boolean; kind?: number; from?: [number, number, number]; speed?: [number, number, number] }) => {
      if (deps.getResetInProgress()) return
      if (e.op === 'strike' && e.at) strike(e.at, e.radius ?? force, e.spark ?? sparks)
      else if (e.op === 'ignite' && e.at) { mover.postMessage({ ignite: e.at, radius: e.radius ?? 4, tick: 0 } satisfies Ask) }
      else if (e.op === 'shoot' && e.from && e.speed) {
        mover.postMessage({ ball: { from: e.from, speed: e.speed, radius: e.radius ?? 4, kind: 12 | (5 << 8) } } satisfies Ask)
        deps.wake()
      }
      else if (e.op === 'cut' && e.at) void cut(e.at, e.radius ?? 44)
      else if (e.op === 'place' && e.at) make(ball(e.at[0], e.at[1], e.at[2], e.radius ?? 5, e.kind ?? (8 | (30 << 8))), e.at)
      else if (e.op === 'set' && e.at) make(ball(e.at[0], e.at[1], e.at[2], e.radius ?? 5, e.kind ?? 0), e.at)
      else if (e.op === 'reset') void reset()
    },
  })
  deps.compat.defineProp('carplay', {
    get: () => carplay.unit?.state ?? null,
    enumerable: true,
    configurable: true,
  })

  let scenariosApiLoaded: ScenariosApi | null = null
  let scenariosApiPromise: Promise<ScenariosApi> | null = null
  const loadScenarios = (): Promise<ScenariosApi> => (scenariosApiPromise ??= import('../../../../../engine/page/scenarios.ts').then(({ createScenarios }) => (scenariosApiLoaded = createScenarios(deps.compat.target as unknown as ScenarioEngine))))
  const scenariosFacade = {
    get names() { return scenariosApiLoaded?.names ?? [] },
    get specs() { return scenariosApiLoaded?.specs ?? [] },
    setup: (name: string, opts?: { seed?: number }) => loadScenarios().then((s) => s.setup(name, opts)),
    capture: () => scenariosApiLoaded?.capture() ?? null,
    restore: (state: ScenarioState) => loadScenarios().then((s) => s.restore(state)),
  }
  deps.compat.attach({ scenarios: scenariosFacade })

  if (scenarioAsked) {
    const scenarioSeed = Number(query.get('seed') ?? '1') || 1
    void firstPicture.then(async () => {
      try {
        const res = await (await loadScenarios()).setup(scenarioAsked, { seed: scenarioSeed })
        over.notice(`Scenario: ${res.name} (seed ${res.seed})`, 5000)
      } catch (err) {
        console.warn(`scenario "${scenarioAsked}":`, err)
        over.notice(`Unknown scenario: ${scenarioAsked}`, 5000)
      }
    })
  }

  return {
    get recorder() { return telemetry },
    get feedback() { return feedback },
    ready,
    ensureTelemetry,
    rebindDevice(nextDevice: GPUDevice) {
      if (telemetry) bindLateListener(nextDevice)
    },
    loadScenarios,
  }
}
