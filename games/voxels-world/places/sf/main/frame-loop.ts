// Main render loop (`frame`), GPU timestamp frame clock, sun-map tile budget (`sunMost`),
// TAA/TSR resolve, glow blit, readiness milestones (`seen`), `burst()`, and road marks loader
// extracted from `engine/page/main.ts` (#73, #140, #165, #255, #330, #450, #704, #840).
import { huskStreet, type HuskCarPose } from '../../../../../engine/page/husk-car.ts'
import { frameTurns } from '../../../../../engine/page/turns.ts'
import { readMappedTimestampBuffer, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { RoadProfiles } from '../../../../../engine/page/marks.ts'
import { createSurveyScheduler } from '../../../../../engine/page/survey-scheduler.ts'
import { FAR_WALLS_ON } from '../../../../../engine/page/wall-surface.ts'
import { TurnBurstController } from '../../../../../engine/page/stream-traversal.ts'
import { ON as BAY_ON, FURNITURE_ON, holds, marks as roadMarks, trackEye } from '../../../../../engine/page/bay.ts'
import { names as streetsNear } from '../bay.ts'
import { releaseBuffer } from '../../../../../engine/page/wasm.ts'
import type { DrivingFrame } from '../../../../../engine/page/feature-registry.ts'
import { isDofActive, isLookCompositeActive } from '../../../../../engine/page/looks.ts'
import type { GlowSource } from '../../../../../engine/page/glow.ts'
import { weaponHasScope } from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { lightInView } from '../../../../../engine/page/hw-ui/key-light.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import type { View } from '../../../../../engine/page/march.ts'
import { MOTION_CUT, motionOn, motionSample, motionSim, motionStart, motionSubmitted, motionWatchMover, PACE_CLOCK_PHASE, paceOn, paceProbe } from '../../../../../engine/page/pace-probe.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { tickIdlePrewarm } from '../../../../../engine/page/pipeline-registry.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import { FrameTimeline, STEER_DETAIL_MS } from '../../../../../engine/page/stall-blame.ts'
import { DRAW_DETAIL_MS, OVERLAY_DETAIL_MS } from '../../../../../engine/page/recorder/timing-probe.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import { createFrameClock, stepFrameClock } from '../../../../../engine/page/steer.ts'
import { streamProbe } from '../../../../../engine/page/stream-probe.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { furniture, furnitureView, type Crackle } from '../../../../../engine/page/street-furniture.ts'
import { createStreetNames } from '../../../../../engine/page/street-names.ts'
import { playClock } from '../../../../../engine/page/play-clock.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { REST_MS } from './camera.ts'
import type { ActiveShaderProbe, SceneRenderer } from './frame-scene.ts'
import { M, type PlayHooks } from '../../../../../engine/page/main/types.ts'
import { populateOverlayInput, prepareBlitOptics, readbackActiveShaderProbe, resolveGlowLook, resolveTaaAndFroxel, type ResolvedBlitOptics, type TaaResolveOut } from './frame-optics.ts'
import { createGpuQueueFence, createHiddenWarmupController, installFrameVisibilityListeners, moonShadowFloor, runFrameBurst, tickFrameSettler } from './frame-settler.ts'


export { governorBudgetMs, SUN_SHARE, worldTakeBudgetMs } from './frame-budget.ts'

const DEFAULT_SPACE_Y = 6_000
const UNDER_GRADE: readonly [number, number] = [1.25, 0.35]
export const MENU_MODES: ReadonlySet<string> = new Set(['settings', 'race-menu', 'lobbies', 'feedback', 'connect', 'radio-picker'])

/** Whether any pause-gating menu mode is present anywhere in the input stack. */
export function hasMenuMode(controls: Pick<Input, 'top' | 'has'>): boolean {
  if (controls.has) {
    for (const name of MENU_MODES) if (controls.has(name)) return true
    return false
  }
  return MENU_MODES.has(controls.top)
}
import { createFrameScratch } from './frame-scratch.ts'
import { createGpuTimes } from './frame-gpu-times.ts'
import { createStreamHint } from './frame-stream-hint.ts'
import { governorBudgetMs, worldTakeBudgetMs } from './frame-budget.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { BurstResult, FrameLoopController, FrameLoopDeps, FrameTimestampClock, SeenTimestamps } from './frame-loop-contract.ts'

export type { BurstResult, FrameLoopController, FrameLoopDeps, FrameTimestampClock, SeenTimestamps } from './frame-loop-contract.ts'

/**
 * Whether this refresh is due, with the GPU queue's answer taken into account (#1658). A refresh that is due but
 * refused (`blocked`) takes no slot: the pacer forgets its schedule, so the very next refresh is due again and the
 * frame drawn then starts a whole interval. It is still due here, since input and physics advance on it.
 */
export function duePacedRefresh(pacing: Pick<PacingFeature, 'due' | 'retry'>, now: number, blocked: boolean): boolean {
  if (!pacing.due(now)) return false
  if (blocked) pacing.retry()
  return true
}

/**
 * The parts of the `steer` lap (`prepareFrame`, from the frame's beginning to the eye's ears and hands), in the order
 * they run (#1658). `record` is the flight recorder and the pacer's fixed step, `living` the riding and living bodies.
 */
const STEER_PARTS = ['record', 'input', 'ahead', 'living', 'carEntry', 'me', 'walk', 'hud', 'governor', 'spells', 'features', 'view', 'fit', 'room', 'staff', 'ears', 'hands'] as const
/** The parts of the `draw` lap (`renderPrepared`, excluding `present`/`ui` intervals owned by separate parent laps), in execution order (#1658/#1924). */
const DRAW_PARTS = ['scene', 'overlays', 'spells', 'taa', 'blit', 'afterSubmit'] as const
/** The parts of the `overlay` phase (`renderPrepared`, from HUD projection through feature overlays), in execution order (#1658/#1924). */
const OVERLAY_PARTS = ['playHud', 'hud', 'interiors', 'social', 'gpuTimes', 'status', 'readiness', 'features'] as const

export interface PartTimer<P extends string = string> {
  readonly timeline: FrameTimeline
  begin(now?: number): void
  /** Advances the active cursor without recording a sub-lap (for interleaved intervals owned by another parent lap). */
  skip(now?: number): void
  end(part: P, now?: number): void
  keep(began: number, totalMs: number): void
}

/** Zero-allocation sub-lap timer: stamps pre-allocated `Float64Array` slots and commits only when `totalMs > thresholdMs`. */
export function createPartTimer<const P extends readonly string[]>(parts: P, thresholdMs: number): PartTimer<P[number]> {
  const starts = new Float64Array(parts.length)
  const ends = new Float64Array(parts.length)
  const timeline = new FrameTimeline()
  let cursor = 0
  return {
    timeline,
    begin(now = performance.now()) {
      starts.fill(0)
      ends.fill(0)
      cursor = now
    },
    skip(now = performance.now()) {
      cursor = now
    },
    end(part: P[number], now = performance.now()) {
      const i = parts.indexOf(part)
      starts[i] = cursor
      ends[i] = now
      cursor = now
    },
    keep(_began: number, totalMs: number) {
      if (!(totalMs > thresholdMs)) return
      for (let i = 0; i < parts.length; i++) {
        if (ends[i] > starts[i]) {
          timeline.begin(starts[i])
          timeline.end(parts[i], ends[i])
        }
      }
    },
  }
}

/** Times the parts of `steer` with no allocation, and keeps them only for a long one (`STEER_DETAIL_MS`). */
export function createSteerParts() {
  return createPartTimer(STEER_PARTS, STEER_DETAIL_MS)
}

/** Times the parts of `draw` with no allocation, and keeps them only for a long one (`DRAW_DETAIL_MS`). */
export function createDrawParts() {
  return createPartTimer(DRAW_PARTS, DRAW_DETAIL_MS)
}

/** Times the parts of `overlay` with no allocation, and keeps them only for a long one (`OVERLAY_DETAIL_MS`). */
export function createOverlayParts() {
  return createPartTimer(OVERLAY_PARTS, OVERLAY_DETAIL_MS)
}

/** Input and physics advance on every due tick. A skipped draw leaves the presentation clock
 * alone so the next draw, governor sample and stall report include the skipped refreshes. */
export function createFrameTicks(frameClock: ReturnType<typeof createFrameClock>) {
  let lastSim = frameClock.last
  return {
    simDt: 0,
    drawDt: 0,
    gap: 0,
    reset: false,
    advance(now: number, nowResting: boolean, wasResting: boolean, blocked: boolean) {
      this.simDt = Math.min(0.1, Math.max(0, now - Math.max(lastSim, frameClock.last)) / 1000)
      lastSim = now
      this.reset = false
      if (blocked) {
        // The rest flag changes on this tick. Carry the wake to the next clock sample.
        if (wasResting && !nowResting) frameClock.resumed = true
        return false
      }
      const { gap, dt, discontinuity } = stepFrameClock(frameClock, now, nowResting, wasResting)
      this.drawDt = dt
      this.gap = gap
      this.reset = discontinuity
      return true
    },
  }
}

/**
 * Owns the GPU timestamp frame clock, sun-map tile budget, per-frame pacing/simulation/world update,
 * `SceneRenderer` + `OverlayRenderer` orchestration, TAA/TSR resolve, glow blit, timestamp readback,
 * opening readiness milestones (`seen`), `burst()`, and deferred road marks loading.
 * Pre-allocates all per-frame parameter structs and scratch containers for zero steady-state GC.
 */
export function createFrameLoop(deps: FrameLoopDeps): FrameLoopController {
  const {
    query,
    canvas,
    context,
    gpu,
    device,
    isLost,
    getLostWhy,
    getPortalAlpha,
    core,
    world,
    march,
    farModel,
    nearLevels,
    askNowDefault,
    getSceneRenderer,
    getOverlayRenderer,
    blit,
    getHwUi,
    taaGlowSrc,
    getTaaPass,
    getTaaSharpness,
    getUpscaleMode,
    getFroxelFog,
    getShaderProbeGpu,
    pacing,
    choice,
    fixed,
    clocked,
    hasExplicitTier,
    hasSavedTier,
    getActiveTier,
    getActiveSpec,
    getUserSetMotionBlur,
    getScale,
    getFlags,
    fit,
    fitOrDrain,
    releaseScreenTargets,
    phone = false,
    steer,
    shedding,
    fixedGpuMs,
    drawnScale,
    autoDetectCtrl,
    isPendingSettingsApply,
    pose,
    view,
    eyeFine,
    project,
    walk,
    getSpeed,
    controls,
    over,
    first,
    joined,
    headlessSession,
    podiumActive: initialPodiumActive,
    getPodiumActive,
    podiumHost,
    arrivalAsked,
    getResting,
    setResting,
    restful,
    leaveLanding,
    getAhead,
    getShot,
    getDriveEnergy,
    getDriveDrift,
    getPlayedHud,
    shown,
    realmLook,
    getGrade,
    easeMood,
    engineFrame,
    features,
    carplay,
    roomedBy,
    rainSheltered,
    spoiled,
    getPlayHooks,
    getWalkInSys,
    getPhoneOs,
    getRewind,
    getSmoke,
    getDebris,
    getRoadTracks,
    getCarWheels,
    getStaff,
    getEars,
    getStreetLife,
    getNeighborhood,
    getSocial,
    getPillars,
    getMapSys,
    getSettingsOpen,
    getFeedback,
    getTelemetry,
    report,
    isMainSurveyReady,
    isResetInProgress,
    getResetWarmFrames,
    decResetWarmFrames,
    getTicking,
    getTickSentAt,
    setTickSentAt,
    afterDissolve,
    firstPictured,
    nearPictured,
    isLoaderDismissed,
    fullBootFrustum,
  } = deps

  const spaceY = deps.spaceY ?? DEFAULT_SPACE_Y
  const bayOn = deps.bayOn ?? BAY_ON
  const started = deps.started ?? performance.now()
  const off = deps.off ?? new Set<string>()
  // (The march's own parts, `shade` and `refl`, are left out by the same names: scripts/frame-ledger.ts, #704.)
  march.ablate = off

  // The GPU's own time for the march, where the device can say: the page's own march, and the march of the world
  // seen through an open window (#367). The picture's size is steered by their sum: by the page's own alone, a window
  // open cost a second march the steer knew nothing of, and the page ran at 30 frames a second beside it.
  // With the frame-pace probe on (`?pace=1`, #704) the clock is also the probe's: a fifth phase (pace-probe.ts
  // `PACE_CLOCK_PHASE`), taken on every other frame it times, whose pairs time the probe's GPU buckets. The probe
  // stamps nothing itself (its own query sets lost the device on Metal). Off, the clock is as it was.
  paceProbe.start({
    on: query.get('pace') === '1',
    frames: Number(query.get('pace-frames')) || undefined,
    targetMs: () => pacing.interval,
    refreshMs: () => pacing.refreshMs,
    clocked: gpu.canTime,
  })
  // The motion probe (#1924, `?motion=1`): every drawn frame's car, eye, camera cuts and bodies, for the playtest.
  motionStart({ on: query.get('motion') === '1', frames: Number(query.get('motion-frames')) || undefined })
  streamProbe.start({
    on: query.get('stream') === '1',
    frames: Number(query.get('pace-frames')) || undefined,
  })
  const clock: FrameTimestampClock | null = gpu.canTime
    ? {
        set: device.createQuerySet({ type: 'timestamp', count: 18 }),
        resolved: device.createBuffer({ label: 'frame-clock-resolved', size: 144, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
        read: device.createBuffer({ label: 'frame-clock-read', size: 144, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
        busy: false,
        phase: 0,
        paceTurn: false,
      }
    : null

  // ── The sun's maps and the frame (#73) ──
  const gpuFence = createGpuQueueFence(query, off, shedding, device, phone)
  const { queue, sunRoom } = gpuFence
  const sunMost = gpuFence.sunMost

  let frames = 0
  const gpuTimes = createGpuTimes({ deps, clock, sunRoom, onReadbackDone: () => {} })
  const { frameCost } = gpuTimes
  /** Frames drawn since the page began, and the display's time of the last one, ms. */
  let drawnFrames = 0, drawnAt = 0
  /** Whether the frame clock times the frame being drawn, and the frames drawn since it last timed one. */
  let clockFrame = false, sinceClockFrame = 2
  const frameClock = createFrameClock(started)
  const ticks = createFrameTicks(frameClock)
  let frameMs = frameClock.frameMs, screenMs = frameClock.screenMs, fastestMs = frameClock.fastestMs

  /** What a frame costs this thread, smoothed, in ms; split into real JS/encode work vs swapchain/submit wait (#155). `heard` is the mover's answers, summed. */
  let cpuMs = 0, lastRawCpuMs = 0, workCpuMs = 0, lastWorkMs = 0, presentWaitMs = 0, mark = 0
  const spent: Record<string, number> = { heard: 0 }
  /** The same parts for the frame now being drawn, or the last one drawn, each as it was and not smoothed: one long frame shows here and hardly at all in `spent` (#367). */
  const laps: Record<string, number> = {
    steer: 0, fallOn: 0, street: 0, update: 0, spoil: 0, step: 0, tend: 0, draw: 0, present: 0,
  }
  const lastLaps: Record<string, number> = {
    steer: 0, fallOn: 0, street: 0, update: 0, spoil: 0, step: 0, tend: 0, draw: 0, present: 0,
  }
  // The pace probe keeps inclusive draw timings. The flight recorder needs disjoint
  // intervals on the browser clock so it can clip each lap to the actual stalled gap.
  const timeline = new FrameTimeline()
  const steerParts = createSteerParts()
  const drawParts = createDrawParts()
  const overlayParts = createOverlayParts()
  const rawPerfScratch = {
    rawCpuMs: 0,
    laps: lastLaps,
    timeline,
    queue,
    steerParts: steerParts.timeline,
    drawParts: drawParts.timeline,
    overlayParts: overlayParts.timeline,
  }
  const recordLastFramePerf = (rawMs: number, fullFrame: boolean) => {
    lastRawCpuMs = rawMs
    lastLaps.steer = laps.steer ?? 0
    lastLaps.fallOn = laps.fallOn ?? 0
    lastLaps.street = laps.street ?? 0
    lastLaps.update = laps.update ?? 0
    lastLaps.spoil = fullFrame ? (laps.spoil ?? 0) : 0
    lastLaps.step = fullFrame ? (laps.step ?? 0) : 0
    lastLaps.tend = fullFrame ? (laps.tend ?? 0) : 0
    lastLaps.draw = fullFrame ? (laps.draw ?? 0) : 0
    lastLaps.present = fullFrame ? (laps.present ?? 0) : 0
  }
  const lap = (name: string) => {
    const t = performance.now()
    timeline.end(name, t)
    laps[name] = t - mark
    spent[name] = (spent[name] ?? 0) * 0.95 + (t - mark) * 0.05
    mark = t
  }

  const watchers = new Set<(gap: number) => void>()
  const hsm = deps.hsm ?? getActiveAppHsm()
  const simClock = deps.simClock ?? getActiveSimClock()
  const externalDriver = deps.externalDriver === true
  const onBurstState = deps.onBurstState
  hsm.setShared(Boolean(joined))
  hsm.setExternalMenuPauseCheck(() => Boolean(getSettingsOpen()) || hasMenuMode(controls))
  simClock.setShared(Boolean(joined))
  const stopPauseTiming = hsm.subscribe(({ pause }) => {
    const recorder = getTelemetry()
    if (recorder?.enabled) recorder.probes.timing.pauseChanged(pause.simPaused, performance.now())
  })

  let rafHandle: number | null = null, saying = '', wasMenuPaused = false
  const scheduleFrame = () => {
    if (externalDriver || rafHandle !== null || isLost() || bursting || hsm.frameSuspended) return
    rafHandle = requestAnimationFrame(frame)
  }
  const cancelScheduledFrame = () => {
    if (rafHandle !== null) {
      cancelAnimationFrame(rafHandle)
      rafHandle = null
    }
  }
  const isMenuPaused = () => {
    const farLink = getPlayHooks()?.getFar() ?? null
    hsm.setShared(Boolean(farLink ?? joined))
    hsm.setEngaged(!first || first.engaged)
    return hsm.menuPaused
  }

  let rewindPrevClock: number | null = null
  let rainTime = 0
  let giEditPending = false
  let giSunPending = false
  let podiumPicturePending: 'hero' | 'pieces' | null = null
  let streetLifeForHusk: Street | null = null
  let aliveForHusk: { huskCars(id: string, out: HuskCarPose[]): HuskCarPose[] } | null = null
  const collectHuskCars = (id: string, out: HuskCarPose[]) => {
    if (streetLifeForHusk) streetLifeForHusk.huskCars(id, out)
    else out.length = 0
    aliveForHusk?.huskCars(id, out)
    return out
  }
  let probeSrgbCanvas: OffscreenCanvas | null = null
  let coldShadeSeen = 0
  let lastColdShadeDrawAt = 0
  // On Apple WebKit, cold `march-shade` first-draws compile Metal pipelines synchronously on the GPU queue (up to ~4 s);
  // on Vulkan/D3D12 `createRenderPipelineAsync` compiles off-thread, so only a brief settle window is needed (#941).
  const coldShadeGuardMs = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent ?? '') ? 4000 : 400
  let frameErrored = false, lastFrameError = '', frameErrorNotes = 0, frameRan = 0
  /** Whether `burst` is drawing frames back to back: a frame it draws asks for no next one. */
  let bursting = false
  /** When the first picture was drawn and when the world round the eye was first whole: ms since the page was asked for. */
  const seen: SeenTimestamps = deps.seen ?? { first: 0, near: 0, whole: 0 }
  let lastCoveredDraw = 0
  let marksAsked = false
  let roadProfiles: RoadProfiles | null = null
  const surveyScheduler = createSurveyScheduler(undefined, undefined, pacing.tier !== 'phone' && FAR_WALLS_ON)
  const turnBurst = new TurnBurstController()
  const streamHint = createStreamHint(world, farModel)
  let prevEyeSpeedMps = 0

  // Reusable per-frame scratch containers to keep `frame()` allocation-free.
  const eyeTrack = trackEye()
  const drivingNow: DrivingFrame = { kmh: 0, slip: 0, drifting: false }
  // The objects each frame is filled into, made once so that `frame()` allocates nothing (frame-scratch.ts).
  const frameScratch = createFrameScratch(clock, shown.rawSun, getActiveTier(), world)
  const {
    heroMaskScratch,
    glowLookScratch,
    eyeWasScratch,
    taaPrevEyeScratch,
    hwUiSizeScratch,
    hudLightScratch,
    taaPrevFwdScratch,
    frustumScratch,
    sunTendTimingScratch,
    sceneInputScratch,
    overlayInputScratch,
    settlerSample,
  } = frameScratch
  const blitOpticsScratch: ResolvedBlitOptics = {
    portalMask: null,
    combatOptics: null,
    drivingOptics: null,
    atmosphereOptics: null,
  }
  const taaResolveScratch: TaaResolveOut = {
    blitSrc: taaGlowSrc,
    taaRan: false,
    glowRcasSharp: 0,
  }
  let eyeWasValid = false
  let lookAsked = false, lookBuilt = false
  let taaPrevValid = false
  let taaPrevTanHalf = 1
  let taaPrevFlags = -1
  let taaPrevMaps = true
  let taaPrevUnder = false
  const kindAt = (x: number, y: number, z: number) => core.world_kind(x, y, z)
  const heldAt = (x: number, z: number) => holds(deps.getInner(), x, z, x + 1, z + 1, 1)
  const streetNames = createStreetNames(furniture, streetsNear)
  const crackle: Crackle = (at, size, kind) => getEars()?.crackle(at, size, kind)
  const groundAtFloor = (x: number, z: number) => core.ground_at(Math.floor(x), Math.floor(z))
  /** Where the ground's surface is, which is what a thing lies on: its top cell is a cell lower, or more where a road is graded. */
  const surfaceAt = (x: number, z: number) => core.surface4_at ? core.surface4_at(Math.floor(x), Math.floor(z)) / 4 : core.ground_at(Math.floor(x), Math.floor(z)) + 1


  const onPodiumPictured = () => podiumHost?.pictured()
  const onPodiumFailed = (e: unknown) => podiumHost?.failed(e)
  const onDissolveShown = () => farModel.shown()

  let loopDestroyed = false
  let removeVisibilityListeners = installFrameVisibilityListeners({
    isStopped: () => loopDestroyed || isLost(),
    phone,
    canReleaseTargets: () => !bursting && hiddenWarmup.pending === 0,
    releaseScreenTargets: () => { releaseScreenTargets?.(); taaPrevValid = false },
    onResume: (now) => {
      gpuFence.resetFence()
      frameClock.resumed = true
      frameClock.last = now
      frameRan = now
      world.resetWatchdog(now)
      if (getTicking() && getTickSentAt() > 0) setTickSentAt(now)
    },
    reconfigureSwapchain: () => {
      // WebKit/iOS can invalidate the WebGPU canvas swapchain while backgrounded even when the device survives.
      try { context.configure({ device, format: gpu.format, alphaMode: getPortalAlpha() ? 'premultiplied' : 'opaque' }) } catch { /* handled on draw or device.lost */ }
    },
  })

  // Reusable prepared-frame state passed from `prepareFrame` (`frame` hook) to `renderPrepared` (`render` hook) with zero allocations.
  const prepared = {
    valid: false,
    now: 0,
    began: 0,
    gap: 0,
    dt: 0,
    podiumActive: false,
    nowResting: false,
    worldRate: 1,
    budget: 16.67,
    samplingCost: false,
    costOrigin: 0,
    resetInProgress: false,
    telemetry: null as Recorder | null,
    ph: null as PlayHooks | null,
    rewind: null as Rewind | null,
    smokeRef: null as Puffs | null,
    v: null as unknown as View,
    to: null as unknown as Offscreen,
    eyeSpeed: 0,
    worldEye: [0, 0, 0] as readonly [number, number, number],
    sceneRenderer: null as unknown as SceneRenderer,
  }

  const handleFrameError = (err: unknown) => {
    if (frameRan > 0) {
      const end = performance.now()
      timeline.end('error', end)
      lastRawCpuMs = Math.max(0, end - frameRan)
    }
    const msg = err instanceof Error ? err.message : String(err)
    getTelemetry()?.error(err, 'frame')
    // A note for each new error, ten at most (#330): a fault that throws every frame would add sixty a second, for good.
    if (msg !== lastFrameError && frameErrorNotes < 10) { frameErrorNotes++; report.notes.push(`frame error: ${msg}`) }
    lastFrameError = msg
    if (!frameErrored) {
      frameErrored = true
      console.error('frame error:', err)
      over.notice(`A frame error occurred: ${msg.slice(0, 140)}`, 6000)
    }
  }

  const prepareFrame = (now: number, inBurst?: boolean): boolean => {
    prepared.valid = false
    if (inBurst !== true) rafHandle = null
    if (loopDestroyed) return false
    if (isLost()) hsm.setPauseReason('lost', true)
    if (isLost() || (hsm.frameSuspended && inBurst !== true)) return false
    const podiumActive = getPodiumActive ? getPodiumActive() : initialPodiumActive
    // (While a burst draws, the screen's own frames wait: the burst's frames are all the GPU is given.)
    if ((bursting || document.hidden) && inBurst !== true) { scheduleFrame(); return false }
    streamProbe.raf(now)
    try {
      // At rest, a screen frame that comes too soon after the last one drawn is let go by, unseen by the watchers too: what
      // they are handed is the time since the last frame drawn. (Two milliseconds short still counts, so 60 Hz gives 30.)
      const wasResting = getResting()
      const nowResting = restful(now)
      setResting(nowResting)
      if (nowResting && now - frameClock.last < REST_MS - 2) return false
      // Quality mode's lock (features/pacing.ts): a refresh between two locked frames is let go by, as the rest above is.
      const blocked = !bursting && gpuFence.blocked()
      if (!duePacedRefresh(pacing, now, blocked)) return false
      if (!blocked) {
        paceProbe.frameStart(now)
        streamProbe.frameStart(now, world.stats)
      }
      const began = mark = performance.now()
      timeline.begin(began)
      steerParts.begin(began)
      const rawGap = Math.max(0, now - frameClock.last)
      // A frame's time is when it was scheduled, which can be before a long task held the thread (#330): the gap is also
      // measured from when the last frame ran, or the watchdogs take a 3 s stall for a stalled worker.
      const ranGap = frameRan > 0 ? began - frameRan : 0
      frameRan = began
      if (rawGap > 1000 || ranGap > 1000) {
        world.resetWatchdog(began)
        if (getTicking() && getTickSentAt() > 0) setTickSentAt(began)
      }
      const telemetry = getTelemetry()
      const mapSys = getMapSys()
      const feedbackUi = getFeedback?.()
      hsm.setEngaged(!first || first.engaged)
      hsm.setPauseReason('settings-apply', isPendingSettingsApply())
      // Pause 3D rendering while the feedback modal is open (after its initial canvas screenshot completes) so typing
      // stays at 60 fps and on-screen keyboard resizes never reallocate GPU targets behind the modal (#1733).
      hsm.setPauseReason('feedback', Boolean(feedbackUi?.isOpen && !feedbackUi.isCapturing))
      hsm.setPauseReason('opaque-map', Boolean(mapSys?.opaque))
      rawPerfScratch.rawCpuMs = lastRawCpuMs
      if (hsm.renderPaused) {
        pacing.governor.resetCostOrigin()
        if (externalDriver && inBurst !== true) simClock.applyRewindDelta(0, 0, now, true)
        simClock.setPaused(true, now)
        getEars()?.setPaused(true)
        const dtPaused = Math.min(0.1, rawGap / 1000)
        for (const each of watchers) each(rawGap)
        telemetry?.frame(dtPaused, rawGap, now, rawPerfScratch)
        frameClock.last = now
        timeline.end('paused', performance.now())
        return false
      }
      if (hsm.opaqueCover && hiddenWarmup.pending === 0) {
        pacing.governor.resetCostOrigin()
        if (externalDriver && inBurst !== true) simClock.applyRewindDelta(0, 0, now, true)
        simClock.setPaused(true, now)
        getEars()?.setPaused(true)
        const dtMap = Math.min(0.1, rawGap / 1000)
        // A pad still steers the map's keys (#382: input.ts's menu layer); what its stick turned is the map's, not the eye's.
        if (!headlessSession) controls.poll?.(dtMap)
        controls.turn()
        for (const each of watchers) each(rawGap)
        telemetry?.frame(dtMap, rawGap, now, rawPerfScratch)
        // While the fullscreen entry map is open, keep background WASM sector workers building the chosen landing spot!
        const ahead = getAhead()
        if (ahead) world.update(eyeFine(ahead))
        carplay.unit?.frame(now, (now - started) / 1000)
        frameClock.last = now
        timeline.end('paused', performance.now())
        return false
      }
      const draw = ticks.advance(now, nowResting, wasResting, blocked)
      const dt = ticks.simDt
      if (draw) {
        drawnFrames++
        drawnAt = now
        // Sample the clock at most every third frame when the cost probe also needs stamps.
        clockFrame = Boolean(clock && !clock.busy) && !(frameCost?.on && sinceClockFrame < 2)
        sinceClockFrame = clockFrame ? 0 : sinceClockFrame + 1
        prepared.samplingCost = Boolean(frameCost?.begin(clockFrame || off.has('frameCost')))
        const gap = ticks.gap
        if (ticks.reset) pacing.resetClock()
        pacing.advance(gap, engineFrame)
        frameTurns.next(gap)
        frameMs = frameClock.frameMs; screenMs = frameClock.screenMs; fastestMs = frameClock.fastestMs
        for (const each of watchers) each(gap)
        telemetry?.frame(ticks.drawDt, gap, now, rawPerfScratch)
      }
      steerParts.end('record')
      // Riding a thing, the eye goes where it goes; otherwise where the keys take it.
      const ph = getPlayHooks()
      if (!headlessSession) controls.poll?.(dt)
      const farLink = ph?.getFar() ?? null
      const isShared = Boolean(farLink ?? joined)
      hsm.setShared(isShared)
      const menuPaused = isMenuPaused()
      if (draw && (menuPaused || ticks.reset)) {
        prepared.costOrigin = 0
        pacing.governor.resetCostOrigin()
      }
      simClock.setShared(isShared, farLink?.clock ?? null, now)
      simClock.setPaused(menuPaused, now)
      playClock.hold(menuPaused && !isShared, now)
      getEars()?.setPaused(hsm.audioPaused)
      if (wasMenuPaused && !menuPaused && getTicking() && getTickSentAt() > 0) setTickSentAt(began)
      wasMenuPaused = menuPaused
      const budget = governorBudgetMs(pacing)
      const resetInProgress = isResetInProgress()
      const shot = getShot()
      steerParts.end('input')
      if (!menuPaused) {
        shot?.before?.()
        ph?.drawAhead(now)
        steerParts.end('ahead')
        // The first that takes the frame keeps it from the rest.
        let taken = resetInProgress
        if (!taken) { taken = ph?.alive.frame(dt) ?? false; steerParts.end('living') }
        if (!taken) { taken = ph?.carEntry?.frame(dt) ?? false; steerParts.end('carEntry') }
        if (!taken) { taken = ph?.me.frame(dt) ?? false; steerParts.end('me') }
        if (!taken) { walk(dt); steerParts.end('walk') }
        ph?.beforeStunts?.(dt, resetInProgress)
        ph?.stuntHud.frame(dt)
        getPhoneOs()?.frame(dt)
        shot?.after(dt)
        steerParts.end('hud')
        // What the thread held of this interval (the last frame's own work, and how long after its refresh this one
        // began: a long task), and whether the world is still arriving: the governor learns nothing from either (#941).
        const arriving = !(seen.near > 0) || now - seen.near < 3000 || resetInProgress || getResetWarmFrames() > 0 || now - lastColdShadeDrawAt < coldShadeGuardMs
        // (The last frame's own work goes beside it: only that says the thread had a hand in a late frame, since a
        // frame also begins long after its refresh when it is the GPU that is behind.)
        if (draw && !ticks.reset) {
          steer(budget, ticks.gap, nowResting, lastWorkMs + Math.max(0, began - now), arriving, lastWorkMs)
          // begin() precedes the decision. Keep the picture chosen here through either resolve.
          prepared.costOrigin = pacing.governor.turn
        }
        if (draw && !ticks.reset && !arriving && !bursting) pacing.worked(now, lastWorkMs, gpuFence.busyMs, ticks.gap)
        steerParts.end('governor')
        // The spells first (#226), by the wall's clock: how fast the world goes this frame, and what they do to the eye.
        ph?.stepSpells(dt)
        ph?.sayDelivered?.()
        steerParts.end('spells')
      } else {
        controls.turn()
      }
      /** How fast the world goes this frame (`SimClock` single source of truth). */
      const worldRate = ph ? ph.worldPace() : simClock.rate
      // The features' frame (feature-registry.ts): written in place, then each feature's fixed steps and tick.
      {
        const f = engineFrame, tel = ph?.alive.telemetry ?? null
        f.now = now; f.seconds = (now - started) / 1000; f.dt = dt; f.worldRate = worldRate
        f.eye[0] = pose.x * M; f.eye[1] = pose.y * M; f.eye[2] = pose.z * M
        const ev = ticks.reset ? (eyeTrack.reset(), eyeTrack.update(f.eye[0], f.eye[2], now)) : eyeTrack.update(f.eye[0], f.eye[2], now)
        f.eyeVelocity[0] = ev[0]; f.eyeVelocity[1] = ev[1]
        if (tel) { drivingNow.kmh = tel.kmh; drivingNow.slip = tel.slip; drivingNow.drifting = tel.drifting; f.driving = drivingNow } else f.driving = null
        f.rain = march.rain; f.dark = march.lights; f.indoors = !!getWalkInSys()?.inside
        // A frame the GPU refused ran no `pacing.advance`: the last drawn frame's fixed steps must not run again (#1658).
        // The next drawn frame's gap carries the skipped time.
        if (!draw) f.steps = 0
        // The darkroom podium stage holds the page's features (the delivery shift, racing) still, as it did before the registry (#584).
        if (!podiumActive && !menuPaused) features.tick()
        steerParts.end('features')
      }
      const rewind = getRewind()
      const clockAlreadyStepped = externalDriver && inBurst !== true
      if (rewind) {
        if (rewindPrevClock === null) {
          if (clockAlreadyStepped && rewind.state !== 'live') {
            simClock.applyRewindDelta(0, dt, now, true)
          } else if (!clockAlreadyStepped) {
            simClock.step(dt, now)
          }
        } else {
          // Replace the engine's pre-frame `clock.step()` with the authoritative rewind delta so
          // frozen/rewinding frames never leak forward `simTime` or `worldCursor` drift (#1506).
          simClock.applyRewindDelta(rewind.clock - rewindPrevClock, dt, now, clockAlreadyStepped)
        }
        rewindPrevClock = rewind.clock
      } else {
        rewindPrevClock = null
        if (!clockAlreadyStepped) simClock.step(dt, now)
      }
      rainTime += dt * worldRate
      const smokeRef = getSmoke()
      smokeRef?.setRate(worldRate)
      const v = view()
      march.setFogEye(v.eye[0])
      steerParts.end('view')
      const to = !draw ? null : fitOrDrain ? fitOrDrain(inBurst !== true) : fit()
      if (draw && !to) {
        // Orientation re-fit on phone destroyed old targets and is draining the GPU queue for ~1 frame before allocating (#1733).
        drawnFrames = Math.max(0, drawnFrames - 1)
        taaPrevValid = false
        timeline.end('paused', performance.now())
        return false
      }
      steerParts.end('fit')
      // How fast the eye goes, metres a second.
      const eyeSpeed = eyeWasValid ? Math.hypot(v.eye[0] - eyeWasScratch[0], v.eye[1] - eyeWasScratch[1], v.eye[2] - eyeWasScratch[2]) / M / Math.max(dt, 1e-3) : 0
      eyeWasScratch[0] = v.eye[0]; eyeWasScratch[1] = v.eye[1]; eyeWasScratch[2] = v.eye[2]; eyeWasValid = true
      march.roofed = roomedBy(dt, eyeSpeed)
      steerParts.end('room')
      getStaff()?.frame(v)
      steerParts.end('staff')
      getEars()?.frame(v.eye, pose.yaw, menuPaused ? 0 : dt)
      steerParts.end('ears')
      if (!menuPaused) {
        ph?.getMagic()?.step(dt)
        ph?.grip.frame()
        ph?.ownHold(v)
      }
      steerParts.end('hands')
      lap('steer')
      steerParts.keep(began, laps.steer)
      const streetLife = getStreetLife()
      const neighborhood = getNeighborhood()
      if (!resetInProgress) {
        const warmFrames = getResetWarmFrames()
        if (warmFrames > 0) {
          // Stagger post-reset world cut, street repopulation, and neighborhood hydration across frames (#255).
          if (warmFrames <= 2) streetLife?.frame(dt * worldRate, v, getTicking())
          if (warmFrames <= 1) neighborhood?.frame(v)
          decResetWarmFrames()
        } else {
          streetLife?.frame(dt * worldRate, v, getTicking())
          neighborhood?.frame(v)
        }
        if (to && streetLife) streetLife.meshFrame()
        // Generated cars drawn as their HSK1 meshes (#961, `?huskCar=` / `?huskCars=`): after meshCars, which shows every voxel look again.
        const husk = huskStreet()
        if (to && husk) {
          if (off.has('husk')) {
            husk.clear?.()
          } else {
            streetLifeForHusk = streetLife ?? null
            aliveForHusk = ph?.alive ?? null
            try { husk.collectAll(collectHuskCars, v, to.size[0], to.size[1]) } finally { streetLifeForHusk = null; aliveForHusk = null }
          }
        }
        lap('street')
        // Post street impulses before the tick that will report their effect.
        // Otherwise a moving pre-impact pose can trigger a second recoil.
        if (!menuPaused) ph?.fallOn(dt)
        lap('fallOn')
      } else {
        lap('street')
        lap('fallOn')
      }
      if (motionOn()) {
        motionWatchMover(ph?.moverWorker?.() ?? null, ph?.moverAge)
        motionSim(now, dt, !to, menuPaused, getTicking(), getTickSentAt())
      }
      if (!to) {
        timeline.end('simulation', performance.now())
        return false
      }
      const worldEye = eyeFine(getAhead() ?? v.eye)
      if (bayOn && !podiumActive && !resetInProgress && (ph?.alive.wheelDrive || world.raceLine || eyeSpeed >= 10)) {
        // (One who flies goes over the roads, not along them: no map, and what is ahead is straight on.)
        streamHint.follow(now, v, ph?.me.jet.on ? null : mapSys?.data ?? null, engineFrame.eyeVelocity, ph?.alive.wheelDrive)
      } else streamHint.stop()
      if (!podiumActive) {
        // Keep frustum-first column prioritization active (`only = false` under #1611 honest boot gate and after `seen.near`)
        // so forward buildings finish first while 360° L0/L1/L2 spawn-radius sectors build in parallel behind the cover.
        frustumScratch.eye = worldEye; frustumScratch.forward = v.forward; frustumScratch.right = v.right
        frustumScratch.tanHalfX = v.tanHalf * (to.size[0] / Math.max(1, to.size[1]))
        world.setFrustum(frustumScratch, !seen.near && !fullBootFrustum)
        // Turn-burst bandwidth reallocation (#1617): on sharp |yawRate| spikes, pause .far band-1/2 and rear
        // hemisphere baking for ~400 ms and funnel 100% of worker + GPU upload byte budget forward.
        const burstActive = turnBurst.update(v.forward[0], v.forward[2], dt, now, !seen.near || resetInProgress)
        world.setTurnBurst(burstActive)
        farModel.setTurnBurst?.(burstActive)
      } else {
        world.setTurnBurst(false)
        farModel.setTurnBurst?.(false)
      }
      // Keep sector `take()` uploads unthrottled on desktop (8 ms paced on phones to avoid upload bursts/spikes)
      // while the opaque loading cover is up; apply normal take budgeting once the loader dismisses (#1611).
      const loaderUp = isLoaderDismissed ? !isLoaderDismissed() : false
      if (seen.near > 0) {
        const isPhone = pacing.tier === 'phone'
        world.takeBudgetMs = loaderUp ? (isPhone ? 8 : Infinity) : worldTakeBudgetMs(eyeSpeed, world.stats.wanted, isPhone)
        world.urgentTakeBudgetMs = loaderUp ? (isPhone ? 8 : Infinity) : (isPhone ? 2.0 : 5.0)
      }
      // Defer starting a new background paged-worker turn inside `world.update()` when this frame
      // will immediately run `stepFight` + `drawMarch` (`flushFrame`), so arriving rocket impacts
      // find the worker free and post at `t ≈ 0` instead of waiting on a turn sent 0.8 ms earlier (#2855).
      const deferPagedSend = Boolean(
        world.paged && seen.near > 0 && !loaderUp && !podiumActive && !off.has('march') && pose.y <= spaceY,
      )
      world.update(worldEye, deferPagedSend)
      if (!podiumActive && seen.near > 0 && now - seen.near >= 3000 && !resetInProgress && getResetWarmFrames() === 0) {
        const newlyLate = world.auditFrustumLateness(worldEye)
        if (newlyLate > 0) telemetry?.recordLateSectorInFrustum(newlyLate, worldEye)
      }
      lap('update')
      // While the opaque loading overlay covers the canvas before `seen.near`, keep feeding sector workers every rAF
      // but throttle invisible WebGPU raymarching to ~4 Hz so the GPU & compositor stay free for the podium video and
      // sector uploads; draw immediately during hidden warmup frames or as soon as the opening frustum is ready (#840, #1611).
      const coverEl = !podiumActive ? document.getElementById('loading') : null
      const cover = seen.first > 0 ? coverEl : null
      if (hiddenWarmup.pending > 0) {
        lastCoveredDraw = now
      } else if (cover && !seen.near) {
        const fp = world.frustumProgress(nearLevels)
        if (!fullBootFrustum) loading.progress(fp.share)
        const nearReady = isMainSurveyReady() && world.stats.stale === 0 && world.stats.made > 0 && fp.done
        const farNeedsTick = !farModel.ready && pose.y <= spaceY && farModel.stats.coming === 0
        if (!nearReady && !farNeedsTick && now - lastCoveredDraw < 250) {
          const end = performance.now()
          timeline.end('loading', end)
          recordLastFramePerf(end - began, false)
          return false
        }
        lastCoveredDraw = now
      } else if (cover && !cover.classList.contains('done') && !cover.classList.contains('failed')) {
        // The same ~4 Hz after the near picture while the loader still covers the canvas (until `done` starts showing it):
        // full-rate draws nobody sees only slow the boxes, uploads and shader compiles it is waiting for.
        if (now - lastCoveredDraw < 250) {
          const end = performance.now()
          timeline.end('loading', end)
          recordLastFramePerf(end - began, false)
          return false
        }
        lastCoveredDraw = now
      }
      const sceneRenderer = getSceneRenderer()
      if (giEditPending && world.stats.stale === 0) {
        giEditPending = false
        march.notifySectorReady?.()
        sceneRenderer.bumpGiForceFull()
        sceneRenderer.giSvgfReset = true
      }
      if (spoiled.length && !off.has('spoil') && world.stats.stale === 0 && world.stats.wanted === 0) {
        for (const edit of spoiled) {
          march.sun.spoil(edit)
          march.notifyWorldEdit?.(edit.box)
        }
        spoiled.length = 0
        giSunPending = true
        sceneRenderer.bumpGiForceFull()
      }
      lap('spoil')
      prepared.now = now
      prepared.began = began
      prepared.gap = ticks.gap
      prepared.dt = ticks.drawDt
      prepared.podiumActive = podiumActive
      prepared.nowResting = nowResting
      prepared.worldRate = worldRate
      prepared.budget = budget
      prepared.resetInProgress = resetInProgress
      prepared.telemetry = telemetry
      prepared.ph = ph
      prepared.rewind = rewind
      prepared.smokeRef = smokeRef
      prepared.v = v
      prepared.to = to
      prepared.eyeSpeed = eyeSpeed
      prepared.worldEye = worldEye
      prepared.sceneRenderer = sceneRenderer
      prepared.valid = true
      return true
    } catch (err) {
      handleFrameError(err)
      return false
    }
  }

  const renderPrepared = (): void => {
    if (!prepared.valid || loopDestroyed) return
    prepared.valid = false
    const {
      now, began, gap, dt, podiumActive, nowResting, worldRate,
      budget, samplingCost, costOrigin, resetInProgress, telemetry, ph,
      rewind, smokeRef, v, to, eyeSpeed, worldEye, sceneRenderer,
    } = prepared
    try {
      const encoder = device.createCommandEncoder()
      const timed = clockFrame
      // Round-robin strictly matched (begin, end) timestamp pairs across 4 phases on the 18-slot query set
      // so every Metal command buffer stays strictly non-nested and well under Apple Silicon's attachment cap.
      const timedPhase = timed ? (clock!.paceTurn ? PACE_CLOCK_PHASE : clock!.phase) : -1
      const timedBase = timed && timedPhase === 0
      // The pace phase (probe on only): slots 0 to 5 as every phase, and the GI, TAA and froxel pairs on the slots phases
      // 0 and 1 give them (pace-probe.ts `PACE_CLOCK_BUCKET_SLOTS`, which says why the other buckets have none).
      const timedPace = timed && timedPhase === PACE_CLOCK_PHASE
      const paceFrame = timed ? paceProbe.frame() : 0
      const carWheelsRef = getCarWheels()
      getDebris()?.step(dt * worldRate, groundAtFloor)
      if (bayOn && FURNITURE_ON) {
        furniture.step(dt * worldRate, v.eye, kindAt, heldAt, surfaceAt, crackle)
        if (furnitureView()) streetNames.step(v.eye[0], v.eye[2])
      }
      if (bayOn) fallenTrees.step(dt * worldRate, kindAt, heldAt)
      ph?.gathering.step(dt * worldRate)
      smokeRef?.step(dt * worldRate)
      if (rewind && smokeRef) smokeRef.setClock(rewind.clock)
      getRoadTracks()?.step(dt * worldRate)
      if (!off.has('wheels') && carWheelsRef && ph) carWheelsRef.step(dt * worldRate, ph.wheelVehicles(), ph.groundUnder)
      lap('step')
      // A 128 m survey follows the camera in 10 m / 12 m strides. During live play, run roadFinish /
      // roadField / wallField off the synchronous rAF path (time-sliced post-frame + double-buffered upload, #1617).
      const surveyActive = bayOn && !podiumActive
      const activeTierNow = getActiveTier()
      const activeSpecNow = getActiveSpec?.() ?? qualitySpecFor(activeTierNow, pacing.tier === 'phone')
      march.roadWeather(surveyActive ? getStreetLife()?.parkedCars : undefined, pacing.tier !== 'phone' && activeTierNow !== 'min' && activeSpecNow.roadSurface === 'full')
      surveyScheduler.frame(core, march, roadProfiles, v.eye[0], v.eye[2], now, surveyActive, bursting || !seen.near)
      for (let mi = 0; mi < world.moved.length; mi++) {
        march.sun.age(world.moved[mi], world.movedShifts[mi])
      }
      // (Moving: more than a metre a second.)
      const moving = eyeSpeed > 1
      sunRoom.moving = moving
      const shadowFloor = moonShadowFloor(moving, march.fastShade, march.day, sunRoom.fixed)
      if (shadowFloor) march.sun.discardSpoiledBelow(shadowFloor)
      sunRoom.most = sunMost(budget, moving, march.fastShade, shadowFloor)
      const sunDrew = sunRoom.drew = march.tend(encoder, v, Math.max(shadowFloor, world.wholeFrom()), sunRoom.most, timed ? sunTendTimingScratch : undefined)
      if (giSunPending && sunDrew === 0) {
        giSunPending = false
        sceneRenderer.bumpGiForceFull()
        sceneRenderer.giSvgfReset = true
      }
      if (moving) sunRoom.owed -= sunDrew * sunRoom.tileMs
      lap('tend')
      const drawBegan = mark
      drawParts.begin(drawBegan)
      const flags = getFlags()
      const eyeJumpM = taaPrevValid ? Math.hypot(v.eye[0] - taaPrevEyeScratch[0], v.eye[1] - taaPrevEyeScratch[1], v.eye[2] - taaPrevEyeScratch[2]) / M : 0
      const fwdDot = taaPrevValid ? v.forward[0] * taaPrevFwdScratch[0] + v.forward[1] * taaPrevFwdScratch[1] + v.forward[2] * taaPrevFwdScratch[2] : 1
      const fovJump = taaPrevValid ? Math.abs(v.tanHalf - taaPrevTanHalf) : 0
      const stateChanged = flags !== taaPrevFlags || march.maps !== taaPrevMaps || march.under !== taaPrevUnder
      // Scale smooth-motion jump allowance with prior driving speed (capped at 18 m) so smooth 150 mph
      // traversal never falsely triggers `cameraCut` / SVGF history resets on a transient slow frame (#1617).
      const smoothJumpLimitM = Math.min(18, Math.max(5, prevEyeSpeedMps * Math.min(dt, 0.2) * 1.8))
      const cameraCut = !taaPrevValid || eyeJumpM > smoothJumpLimitM || fwdDot < 0.7 || fovJump > 0.15 || stateChanged
      prevEyeSpeedMps = cameraCut ? 0 : eyeSpeed

      sceneInputScratch.encoder = encoder
      sceneInputScratch.to = to
      sceneInputScratch.v = v
      sceneInputScratch.flags = flags
      sceneInputScratch.dt = dt
      sceneInputScratch.now = now
      sceneInputScratch.worldRate = worldRate
      sceneInputScratch.podiumActive = podiumActive
      sceneInputScratch.cameraCut = cameraCut
      sceneInputScratch.timed = timed
      sceneInputScratch.timedPhase = timedPhase
      sceneInputScratch.timedBase = timedBase
      sceneInputScratch.timedPace = timedPace
      sceneInputScratch.resetInProgress = isResetInProgress()
      // (Read before the scene pass takes them: why TAA's history is dropped this frame, when the probe records.)
      const cutBits = !motionOn() ? 0 : (!taaPrevValid ? MOTION_CUT.invalid : 0) | (eyeJumpM > smoothJumpLimitM ? MOTION_CUT.teleport : 0) | (fwdDot < 0.7 ? MOTION_CUT.turn : 0) | (fovJump > 0.15 ? MOTION_CUT.fov : 0) |
        (flags !== taaPrevFlags ? MOTION_CUT.flags : 0) | (march.maps !== taaPrevMaps ? MOTION_CUT['march.maps'] : 0) | (march.under !== taaPrevUnder ? MOTION_CUT['march.under'] : 0) |
        (sceneRenderer.taaNeedsReset ? MOTION_CUT.requested : 0) | (sceneRenderer.taaWasActive ? 0 : MOTION_CUT['was-inactive'])
      const sceneOut = sceneRenderer.renderScenePass(sceneInputScratch)
      world.paged?.pump()
      if (motionOn()) motionSample({
        now, simDt: ticks.simDt, drawDt: dt, worldRate, paused: isMenuPaused(), eye: v.eye, forward: v.forward, right: v.right, up: v.up, tanHalf: v.tanHalf, aspect: sceneOut.aspect,
        indoors: !!getWalkInSys()?.inside, taaReset: sceneOut.taaReset, cutBits, held: (code) => controls.held(code), alive: ph?.alive ?? null, husk: huskStreet() ?? null,
      })
      drawParts.end('scene')

      const upscaleMode = getUpscaleMode()
      const pillars = getPillars()
      const lowTierNow = pacing.tier === 'phone' || activeTierNow === 'min'
      // The look comes from the marcher itself: the pillars load only when a photo tool asks for them, and motion blur
      // waited on them without ever being drawn (#2572). Its shaders are built aside, so the first drive never stops for them.
      const wantsLook = march.lookTheme !== 'natural' || march.motionBlur > 0 || Boolean(march.dof?.enabled)
      if (wantsLook && !lookAsked) { lookAsked = true; void blit.warmLook().then((built) => { lookBuilt = built }) }
      const rawGlowLook = wantsLook && lookBuilt ? march.buildGlowLook({ time: (now - started) / 1000 }) : null
      const glowLook = resolveGlowLook(rawGlowLook, ph, lowTierNow, activeSpecNow, getUserSetMotionBlur, v, sceneOut.aspect, glowLookScratch, heroMaskScratch, frameMs)
      const overlayAuxNeeded = Boolean(isLookCompositeActive(glowLook) || isDofActive(glowLook))
      let drewPieces = false
      let froxelFogRan = false, fogCarried = false
      let deferredFroxelSkyWeight: number | null = null
      if (!sceneOut.inSpace) {
        const overlayOut = getOverlayRenderer().draw(populateOverlayInput(
          overlayInputScratch, encoder, to, v, sceneOut, dt, worldRate, activeTierNow, activeSpecNow,
          flags, podiumActive, cameraCut, overlayAuxNeeded, upscaleMode,
          shown.direct, shown.low, timedBase, timedPace, heldAt, groundAtFloor,
        ))
        drewPieces = overlayOut.drewPieces
        sceneRenderer.lastCatenaryActive = overlayOut.lastCatenaryActive
        froxelFogRan = overlayOut.froxelFogRan
        fogCarried = overlayOut.fogCarried
        deferredFroxelSkyWeight = overlayOut.deferredFroxelSkyWeight
        drawParts.end('overlays')
      }

      // The Cleave's seam and point and time's motes, over everything; then what they do to the whole picture (glow.ts).
      const fxNow = ph ? ph.drawSpells(encoder, to, v, (now - started) / 1000) : null
      drawParts.end('spells')
      const { blitSrc, taaRan, glowRcasSharp } = resolveTaaAndFroxel(
        taaResolveScratch, encoder, to, v, sceneOut, sceneRenderer, march, farModel.depth,
        canvas, blit.exposureBuffer, taaGlowSrc, getTaaPass(), getFroxelFog(), pillars,
        upscaleMode, getTaaSharpness(), off, deferredFroxelSkyWeight, timedBase, timedPace,
        frameScratch, gpuTimes.clearTaa,
      )
      sceneRenderer.taaWasActive = sceneOut.taaActive
      taaPrevEyeScratch[0] = v.eye[0]; taaPrevEyeScratch[1] = v.eye[1]; taaPrevEyeScratch[2] = v.eye[2]
      taaPrevFwdScratch[0] = v.forward[0]; taaPrevFwdScratch[1] = v.forward[1]; taaPrevFwdScratch[2] = v.forward[2]
      taaPrevTanHalf = v.tanHalf
      taaPrevValid = true
      taaPrevFlags = flags; taaPrevMaps = march.maps; taaPrevUnder = march.under
      if (pose.y > spaceY) {
        sceneRenderer.prevOverlayValid = false
      } else {
        sceneRenderer.recordPrevOverlayView(v, to.size[0] / Math.max(1, to.size[1]))
      }
      easeMood(Math.min(nowResting ? gap : frameMs, 100) / 1000, getGrade())
      const portalAlpha = getPortalAlpha()
      const texBegan = performance.now()
      drawParts.end('taa', texBegan)
      let backbufferView: GPUTextureView
      try {
        backbufferView = context.getCurrentTexture().createView()
      } catch {
        context.configure({ device, format: gpu.format, alphaMode: portalAlpha ? 'premultiplied' : 'opaque' })
        backbufferView = context.getCurrentTexture().createView()
      }
      const texEnd = performance.now()
      drawParts.skip(texEnd)
      timeline.end('draw', texBegan)
      timeline.end('present', texEnd)
      const texMs = texEnd - texBegan
      if (!off.has('glow')) {
        // Reset eye adaptation strictly on real camera cuts/teleports (never on taaReset so walking out of interiors adapts smoothly).
        if (cameraCut) blit.resetAutoExposure()
        const glowNight = march.under || pose.y > spaceY ? 0 : 1 - march.day
        const opt = prepareBlitOptics(
          blitOpticsScratch, frameScratch, portalAlpha, farModel.portalMask, to, v, march, core, query, off,
          activeSpecNow, lowTierNow, podiumActive, pose.y, spaceY, rainTime, glowNight, shown.direct, ph, getDriveEnergy,
        )
        const underCover = march.rain > 0 && rainSheltered()
        blit.setVeil(!off.has('hwui') && !!getHwUi?.()?.wheelNow())
        blit(
          encoder,
          blitSrc,
          backbufferView,
          // Walk-ins stay in the street world. Shelter the player from the
          // screen-space streaks without switching off rain on the street.
          getWalkInSys()?.inside || march.under || pose.y > spaceY ? 0 : march.rain * (0.35 + 0.65 * march.day) * (ph?.alive.inside ? 0.45 : 1),
          rainTime,
          march.under ? UNDER_GRADE : realmLook.grade ?? getGrade(),
          glowNight,
          realmLook.tint,
          getDriveEnergy(),
          getDriveDrift(),
          fxNow,
          fxNow || ph?.me.scoped || opt.combatOptics || underCover ? to.depth : null,
          opt.portalMask,
          glowLook,
          march.day,
          worldRate,
          shown.low,
          glowRcasSharp,
          ph?.me.scoped ? to.size : weaponHasScope(ph?.me.weapon?.anim?.tool) ? 'warm' : undefined,
          opt.combatOptics,
          underCover ? to.size : undefined,
          opt.drivingOptics,
          opt.atmosphereOptics,
        )
      }
      if (timed && clock) {
        encoder.resolveQuerySet(clock.set, 0, 18, clock.resolved, 0)
        encoder.copyBufferToBuffer(clock.resolved, 0, clock.read, 0, 144)
      }
      const hwUi = getHwUi?.()
      const drawUi = hwUi && !off.has('glow') && !off.has('hwui')
      if (!drawUi) frameCost?.resolve(encoder, getScale(), costOrigin)
      const subBegan = performance.now()
      drawParts.end('blit', subBegan)
      device.queue.submit([encoder.finish()])
      // Kick any pending off-rAF time-sliced road/wall survey stage only after GPU commands are submitted (#1617).
      surveyScheduler.kickAfterSubmit()
      // Submit the scene first. A failed UI pass must never invalidate the player's picture.
      const uiBegan = performance.now()
      if (drawUi) {
        hwUiSizeScratch[0] = canvas.width; hwUiSizeScratch[1] = canvas.height
        hwUi.submit(blitSrc, backbufferView, hwUiSizeScratch, blit.exposure(),
          // The HUD's one light leans to the side the sun is on, or at night the moon; where there is neither it rests.
          getWalkInSys()?.inside || march.under || pose.y > spaceY || podiumActive || ph?.alive.inside ? null : lightInView(shown.sun, v.right, v.up, hudLightScratch))
      } else hwUi?.deactivate()
      // DOM measurement and encoding are CPU work, even after the scene submit.
      const uiEnd = performance.now()
      drawParts.skip(uiEnd)
      timeline.end('draw', subBegan)
      timeline.end('present', uiBegan)
      timeline.end('ui', uiEnd)
      const uiWorkMs = uiEnd - uiBegan
      if (drawUi && samplingCost && frameCost) {
        // Include the separately submitted UI passes. Keep the readback independent
        // of a rejected or empty UI command buffer. Only in-order GPUs sample here.
        const readback = device.createCommandEncoder({ label: 'frame-cost-readback' })
        frameCost.resolve(readback, getScale(), costOrigin)
        device.queue.submit([readback.finish()])
      }
      frameCost?.submitted()
      gpuFence.noteSubmitted()
      if (motionOn()) motionSubmitted(device.queue)
      if ((podiumPicturePending === 'pieces' && drewPieces)) {
        podiumPicturePending = null
        void device.queue.onSubmittedWorkDone().then(onPodiumPictured, onPodiumFailed)
      }
      const activeProbe: ActiveShaderProbe | null = sceneOut.activeProbe
      const shaderProbeGpu = getShaderProbeGpu()
      if (activeProbe && shaderProbeGpu) {
        probeSrgbCanvas = readbackActiveShaderProbe(canvas, probeSrgbCanvas, activeProbe, shaderProbeGpu)
      }
      if (pose.y <= spaceY) pillars?.afterSubmit(now, v, flags, (now - started) / 1000)
      const presentMs = texMs + (performance.now() - subBegan - uiWorkMs)
      laps.present = presentMs
      spent.present = (spent.present ?? 0) * 0.95 + presentMs * 0.05
      telemetry?.onPresented(canvas)
      // A first draw with a `march-shade` pipeline: on WebKit its Metal compiles now, on the GPU's serial queue, and can
      // hold the page for seconds; the crash box writes it at once so a tab that dies in it says so (#707).
      if (march.coldShadeDraws !== coldShadeSeen) {
        coldShadeSeen = march.coldShadeDraws
        lastColdShadeDrawAt = now
        telemetry?.event('cold_draw', { n: coldShadeSeen })
      }
      lap('draw')
      const drawEnd = mark
      drawParts.end('afterSubmit', drawEnd)
      drawParts.keep(drawBegan, (texBegan - drawBegan) + (subBegan - texEnd) + (drawEnd - uiEnd))
      const overlayBegan = drawEnd
      overlayParts.begin(overlayBegan)
      const playHudParts = getPlayedHud()?.parts()
      overlayParts.end('playHud')
      over.frame(project, playHudParts)
      overlayParts.end('hud')
      const walkInSys = getWalkInSys()
      if (walkInSys) {
        walkInSys.projectOverlay(project)
        overlayParts.end('interiors')
      }
      const social = getSocial()
      if (social) {
        social.frame()
        overlayParts.end('social')
      }
      if (timed && clock && gpuTimes.readbackOptions) {
        clock.busy = true
        const sampled = gpuTimes.sample
        sampled.phase = timedPhase
        // The scale this frame was drawn at: the governor reads its march time per pixel, not as now.
        sampled.scale = getScale()
        sampled.paceFrame = paceFrame
        sampled.sunDrew = sunDrew
        sampled.windowed = sceneOut.windowed
        sampled.gtaoRan = sceneOut.gtaoRan
        sampled.taaRan = taaRan
        sampled.clusterRan = sceneOut.clusterRan
        sampled.dynShadowRan = sceneOut.dynShadowRan
        sampled.volCloudsRan = sceneOut.volCloudsRan
        sampled.froxelFogRan = froxelFogRan
        sampled.fogCarried = fogCarried
        sampled.giRan = sceneOut.giRan
        sampled.giCarried = sceneOut.giCarried
        // The pace phase comes between two of the clock's own (probe on only); they keep their order.
        if (timedPace) clock.paceTurn = false
        // (Phases 1 and 2 time the light's volumes. A frame that carried them has nothing to time, and the phase goes on all the
        // same: kept, it could meet such a frame every time and leave the others without their turn.)
        else { clock.phase = sceneOut.giRan ? ((clock.phase + 1) & 3) : 0; clock.paceTurn = paceOn() }
        void readMappedTimestampBuffer(gpuTimes.readbackOptions)
        overlayParts.end('gpuTimes')
      }
      if (++frames % 15 === 0) {
        const s = world.stats
        over.status(`${saying ? `${saying} · ` : ''}${(1000 / frameMs).toFixed(0)} fps · march ${gpuTimes.gpuMs.toFixed(1)} ms at ${to.size[0]} x ${to.size[1]} · ${s.wanted ? `making ${s.wanted} sectors` : 'world made'} · ${(s.poolUsed / 262144).toFixed(0)} of ${(s.poolWords / 262144).toFixed(0)} MB${s.full ? ` · ${s.full} did not fit` : ''} · ${pose.x.toFixed(0)}, ${pose.y.toFixed(0)}, ${pose.z.toFixed(0)} m · ${getSpeed().toFixed(0)} m/s`)
        overlayParts.end('status')
      }
      // For whoever measures (test/sf.mjs): the first picture handed to the GPU, and the first with every box of the world made.
      if (!seen.first) { seen.first = performance.now(); firstPictured() }
      // The picture with the place in it (as player/stage.ts counts it): every box whole across its middle half.
      // And the far model's share of it (far.ts `ready`): at the landing, the faces seen from there of every far tile in the
      // view, so that the skyline is in the first picture; then what the view needs past the cut, and once the visitor leaves the first view the rest (leaveLanding).
      // The loader's last stage (loading.ts): frustum-first readiness of the opening view's near sectors + skyline (`farModel.ready`),
      // then immediately un-gating back-hemisphere & coarse sectors to stream while the loader dissolves (#840).
      if (!seen.near) {
        const fp = world.frustumProgress(nearLevels)
        if (!fullBootFrustum) loading.progress(arrivalAsked ? fp.share * 0.82 : fp.share)
        if (isMainSurveyReady() && world.stats.stale === 0 && world.stats.made > 0 && (farModel.ready || pose.y > spaceY) && fp.done) {
          seen.near = performance.now()
          world.askOnAnswer = askNowDefault
          // Time-budget incoming worker column `take()` uploads once the loader dismisses so bursts of completions
          // spread across frames without slowing behind-loader spawn uploads (#840, #1611).
          world.takeBudgetMs = (isLoaderDismissed && !isLoaderDismissed()) ? (pacing.tier === 'phone' ? 8 : Infinity) : 2.0
          if (!podiumActive) {
            frustumScratch.eye = worldEye; frustumScratch.forward = v.forward; frustumScratch.right = v.right
            frustumScratch.tanHalfX = v.tanHalf * (to.size[0] / Math.max(1, to.size[1]))
            world.setFrustum(frustumScratch, false)
          } else {
            world.setFrustum(null, false)
          }
          void afterDissolve.then(onDissolveShown)
          nearPictured()
        }
      }
      leaveLanding()
      if (!seen.whole && world.stats.wanted === 0 && world.stats.stale === 0 && world.stats.made > 0) seen.whole = performance.now()
      overlayParts.end('readiness')
      features.overlay()
      const overlayEnd = performance.now()
      overlayParts.end('features', overlayEnd)
      timeline.end('overlay', overlayEnd)
      overlayParts.keep(overlayBegan, overlayEnd - overlayBegan)
      const frameCpuMs = overlayEnd - began
      recordLastFramePerf(frameCpuMs, true)
      const workMs = Math.max(0, frameCpuMs - presentMs)
      cpuMs += (frameCpuMs - cpuMs) * 0.05
      workCpuMs += (workMs - workCpuMs) * 0.05
      lastWorkMs = workMs
      presentWaitMs += (presentMs - presentWaitMs) * 0.05
      frameCost?.note(gap, workMs, presentMs)
      drawnScale.renderScale = to.size[0] / Math.max(1, canvas.width)
      drawnScale.shed = pacing.governor.shed
      tickFrameSettler(
        settlerSample, pacing, choice, hasExplicitTier, hasSavedTier, fixed, query, first, hsm,
        podiumActive, resetInProgress, getResetWarmFrames(),
        seen, now, world.stats.stale, lastColdShadeDrawAt, coldShadeGuardMs, gap,
        getActiveTier(), gpuTimes.gpuMs, fixedGpuMs(), workCpuMs, autoDetectCtrl,
      )
      paceProbe.noteStructuralFrame(gap)
      paceProbe.notePeakInFlightPostBoot(gpu.pipelines.peakInFlightPostBoot)
      paceProbe.frameEnd(laps, engineFrame, drawnScale)
      streamProbe.frameEnd(device.queue, engineFrame.eye, sunRoom.drew)
      // Softly drain at most 1 background `'idle'` pipeline compile per 200 ms when frame CPU work < 10 ms (#1610).
      // Use `workCpuMs` (CPU frame work time) rather than rAF interval `frameMs` (~16.7 ms at 60 Hz) so 60 Hz displays drain cleanly.
      tickIdlePrewarm(device, { nowMs: now, frameMs: workCpuMs, isStopped: isLost, onDrained: deps.onIdlePrewarmDrained })
      hiddenWarmup.noteFrameDrawn()
      timeline.end('tail', performance.now())
    } catch (err) {
      handleFrameError(err)
    }
  }

  const frame = (now: number, inBurst?: boolean) => {
    try {
      if (prepareFrame(now, inBurst)) renderPrepared()
    } finally {
      if (!isLost() && !bursting && !hsm.frameSuspended) scheduleFrame()
    }
  }

  const burst = (n = 24): Promise<BurstResult> => runFrameBurst(n, {
    device,
    isLost,
    getLostWhy,
    setBursting: (on) => { bursting = on; onBurstState?.(on) },
    drawOne: (t) => frame(t, true),
  })

  // The road's paint and rails (#450): lines the march draws over the asphalt (marks.ts), asked for once the place is
  // shown round the eye, so the first picture waits on none of their bytes. Until then a road is bare asphalt.
  // One that fails is asked for again, four times at most, 15 s apart.
  const markRoads = (tries: number): void => {
    marksAsked = true
    void roadMarks().then((bytes) => {
      if (bytes) {
        try {
          if (march.marks(bytes, profiles => { roadProfiles = profiles }) < 0) console.error('marks.bin is not marks')
        } finally { releaseBuffer(bytes) }
      } else if (tries > 1) setTimeout(() => markRoads(tries - 1), 15_000)
    })
  }

  const hiddenWarmup = createHiddenWarmupController({
    isStopped: () => loopDestroyed || isLost(),
    canPumpHidden: () => document.hidden && !bursting && !hsm.frameSuspended,
    runSingleFrame: () => { if (prepareFrame(performance.now(), true)) renderPrepared() },
  })
  const runHiddenWarmupFrames = (count = 2): Promise<number> => hiddenWarmup.run(count)

  let startedLoop = false
  const start = (): void => {
    if (startedLoop) return
    startedLoop = true
    if (bayOn) void afterDissolve.then(() => { if (!marksAsked) markRoads(4) })
    scheduleFrame()
  }
  const setShellSuspended = (on: boolean): void => {
    const want = Boolean(on)
    if (want === hsm.hasPauseReason('shell')) return
    hsm.setPauseReason('opaque-map', Boolean(getMapSys()?.opaque))
    hsm.setPauseReason('shell', want)
    simClock.setPaused(hsm.simPaused)
    if (want) {
      gpuFence.resetFence()
      cancelScheduledFrame()
      getEars()?.setPaused(true)
    } else if (startedLoop) {
      frameClock.last = performance.now()
      if (!hsm.audioPaused) getEars()?.setPaused(false)
      scheduleFrame()
    }
  }

  return {
    started,
    clock,
    frameCost,
    get drawnFrames() { return drawnFrames },
    get drawnAt() { return drawnAt },
    sunRoom,
    frameClock,
    watchers,
    off,
    laps,
    lastLaps,
    spent,
    seen,
    get marksAsked() { return marksAsked },
    get gpuInFlight() { return gpuFence.inFlight },
    get frameMs() { return frameMs },
    get screenMs() { return screenMs },
    get fastestMs() { return fastestMs },
    get gpuMs() { return gpuTimes.gpuMs },
    get totalGpuMs() { return gpuTimes.computeTotalGpuMs() },
    get gpuPassMs() {
      const out = gpuTimes.snapshotGpuPassMs()
      out.queueWaitMs = gpuFence.waitMs
      out.gpuInFlight = gpuFence.inFlight
      return out
    },
    get marchMs() { return gpuTimes.marchMs },
    get windowMs() { return gpuTimes.windowMs },
    get cpuMs() { return cpuMs },
    get lastRawCpuMs() { return lastRawCpuMs },
    get workCpuMs() { return workCpuMs },
    get presentWaitMs() { return presentWaitMs },
    get taaMs() { return gpuTimes.taaMs },
    get gtaoMs() { return gpuTimes.gtaoMs },
    get clusterLightsMs() { return gpuTimes.clusterLightsMs },
    get dynShadowsMs() { return gpuTimes.dynShadowsMs },
    get volCloudsMs() { return gpuTimes.volCloudsMs },
    get froxelFogMs() { return gpuTimes.froxelFogMs },
    get giMs() { return getSceneRenderer().giMs },
    get giCascadeMs() { return getSceneRenderer().giCascadeMs },
    get giTraceMs() { return getSceneRenderer().giTraceMs },
    get giSvgfMs() { return getSceneRenderer().giSvgfMs },
    get soloSimTime() { return simClock.worldCursor },
    get rainTime() { return rainTime },
    get paused() { return hsm.hasPauseReason('manual') },
    set paused(v: boolean) { hsm.setPauseReason('manual', Boolean(v)); simClock.setPaused(hsm.simPaused) },
    get renderPaused() { return hsm.renderPaused },
    get shellSuspended() { return hsm.hasPauseReason('shell') },
    setShellSuspended,
    get saying() { return saying },
    set saying(v: string) { saying = v },
    get podiumPicturePending() { return podiumPicturePending },
    set podiumPicturePending(v: 'hero' | 'pieces' | null) { podiumPicturePending = v },
    sunMost,
    isMenuPaused,
    markGiEditPending() { giEditPending = true },
    markRoads,
    burst,
    runHiddenWarmupFrames,
    prepareFrame,
    renderPrepared,
    frame,
    start,
    destroy() {
      if (loopDestroyed) return
      loopDestroyed = true
      stopPauseTiming()
      hiddenWarmup.cancel()
      gpuFence.resetFence()
      cancelScheduledFrame()
      surveyScheduler.dispose()
      removeVisibilityListeners?.()
      removeVisibilityListeners = null
      if (frameCost) {
        try { frameCost.destroy() } catch { /* ignore */ }
      }
      if (clock) {
        try { clock.set.destroy() } catch { /* ignore */ }
        try { clock.resolved.destroy() } catch { /* ignore */ }
        try { clock.read.destroy() } catch { /* ignore */ }
      }
    },
  }
}
