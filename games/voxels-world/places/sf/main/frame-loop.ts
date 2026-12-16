// Main render loop (`frame`), GPU timestamp frame clock, sun-map tile budget (`sunMost`),
// TAA/TSR resolve, glow blit, readiness milestones (`seen`), `burst()`, and road marks loader
// extracted from `engine/page/main.ts` (#73, #140, #165, #255, #330, #450, #704, #840).
import { huskStreet, type HuskCarPose } from '../../../../../engine/page/husk-car.ts'
import { readMappedTimestampBuffer, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { AutoSettlerSample } from '../../../../../engine/page/auto-detect.ts'
import type { RoadProfiles } from '../../../../../engine/page/marks.ts'
import { createSurveyScheduler } from '../../../../../engine/page/survey-scheduler.ts'
import { TurnBurstController } from '../../../../../engine/page/stream-traversal.ts'
import { ON as BAY_ON, FURNITURE_ON, holds, marks as roadMarks, trackEye } from '../../../../../engine/page/bay.ts'
import { names as streetsNear } from '../bay.ts'
import { releaseBuffer } from '../../../../../engine/page/wasm.ts'
import type { DrivingFrame } from '../../../../../engine/page/feature-registry.ts'
import { isDofActive, isLookCompositeActive, type HeroChassisMask } from '../../../../../engine/page/looks.ts'
import type { AtmosphereOpticsInput, CombatOpticsInput, DrivingOpticsInput, GlowSource, PortalMask } from '../../../../../engine/page/glow.ts'
import type { SpeedOpticsLevel } from '../../../../../engine/page/hud-shell.ts'
import type { HeroFrame } from '../../../../../engine/page/hero-mesh.ts'
import { isReducedMotion, weaponHasScope } from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { SUN_TILES_A_FRAME, bounded, type View } from '../../../../../engine/page/march.ts'
import { PACE_CLOCK_PHASE, PACE_GPU_POST_FX, paceOn, paceProbe, paceRan } from '../../../../../engine/page/pace-probe.ts'
import { qualitySpecFor } from '../../../../../engine/page/perf-mode.ts'
import { tickIdlePrewarm } from '../../../../../engine/page/pipeline-registry.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import { FrameTimeline } from '../../../../../engine/page/stall-blame.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import { createFrameClock, stepFrameClock } from '../../../../../engine/page/steer.ts'
import { streamProbe } from '../../../../../engine/page/stream-probe.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture, furnitureView, type Crackle } from '../../../../../engine/page/street-furniture.ts'
import { createStreetNames } from '../../../../../engine/page/street-names.ts'
import { playClock } from '../../../../../engine/page/play-clock.ts'
import { getActiveAppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { REST_MS } from './camera.ts'
import type { OverlayFrameInput } from './frame-overlays.ts'
import type { ActiveShaderProbe, SceneRenderer } from './frame-scene.ts'
import type { SunRoomStats } from './local-ui.ts'
import { FINE, M, type PlayHooks } from '../../../../../engine/page/main/types.ts'

declare global { var VW_LANDING: boolean | undefined }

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
import { createFrameScratch, EMPTY_STREET_MESH_CARS } from './frame-scratch.ts'
import { createGpuTimes } from './frame-gpu-times.ts'
import { createStreamHint } from './frame-stream-hint.ts'
import { governorBudgetMs, SUN_SHARE, worldTakeBudgetMs } from './frame-budget.ts'
import type { BurstResult, FrameLoopController, FrameLoopDeps, FrameTimestampClock, SeenTimestamps } from './frame-loop-contract.ts'

export type { BurstResult, FrameLoopController, FrameLoopDeps, FrameTimestampClock, SeenTimestamps } from './frame-loop-contract.ts'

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
    getInteriorSys,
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
  // (The march's own parts, `shade` and `refl`, are left out by the same names: scripts/frame-ledger.mjs, #704.)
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
  /** Estimated GPU frames still awaiting completion, used to shed optional shadow-tile refreshes before queue depth builds latency. Uses `clock.busy` directly (zero IPC) when timestamps exist, or a single non-overlapping `onSubmittedWorkDone` fence otherwise. */
  let gpuInFlight = 0
  let gpuFenceArmed = false
  let gpuSubmitSeq = 0
  let gpuFenceSeq = 0
  const onGpuFenceDone = () => { gpuFenceArmed = false; gpuInFlight = Math.max(0, gpuSubmitSeq - gpuFenceSeq) }
  const onGpuFenceErr = () => { gpuFenceArmed = false; gpuInFlight = 0 }

  const sunRoom: SunRoomStats = {
    tileMs: 1,
    share: 0,
    owed: 0,
    most: 0,
    drew: 0,
    moving: false,
    fixed: query.has('suntiles') ? bounded(query.get('suntiles'), 8, 0, 64, true) : null,
  }
  /** How many tiles this frame has room for: `budget` is the frame's time (ms), `moving` whether the eye moved. */
  const sunMost = (budget: number, moving: boolean): number => {
    if (sunRoom.fixed !== null) return sunRoom.fixed
    if (off.has('sun')) return 0
    if (!moving) { sunRoom.owed = 0; return gpuInFlight >= 3 ? Math.min(2, SUN_TILES_A_FRAME) : SUN_TILES_A_FRAME }
    // When 2+ submitted frames are already queued on the GPU, pause optional sun-tile ray work so queue latency drains.
    if (gpuInFlight >= 2) return 0
    // Quality step `sunTilesHalfShare` (res-governor.ts): half the share while the governor sheds it.
    const share = sunRoom.share = SUN_SHARE * budget * (shedding('sunTilesHalfShare') ? 0.5 : 1)
    sunRoom.owed = Math.min(sunRoom.owed + share, Math.max(share, sunRoom.tileMs))
    return Math.min(SUN_TILES_A_FRAME, Math.floor(sunRoom.owed / sunRoom.tileMs))
  }

  let frames = 0
  const gpuTimes = createGpuTimes({ deps, clock, sunRoom, onReadbackDone: () => { gpuInFlight = 0 } })
  const { frameCost } = gpuTimes
  /** Frames drawn since the page began, and the display's time of the last one, ms. */
  let drawnFrames = 0, drawnAt = 0
  /** Hidden full-scene warmup frames requested behind the loading cover before camera handoff (#1611). */
  let hiddenWarmupPending = 0, hiddenWarmupDone = 0
  let hiddenWarmupResolve: ((ran: number) => void) | null = null
  /** Whether the frame clock times the frame being drawn, and the frames drawn since it last timed one. */
  let clockFrame = false, sinceClockFrame = 2
  const frameClock = createFrameClock(started)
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
  const rawPerfScratch = { rawCpuMs: 0, laps: lastLaps, timeline }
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
  let streetMeshCars: readonly StreetMeshCar[] = EMPTY_STREET_MESH_CARS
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
  const surveyScheduler = createSurveyScheduler()
  const turnBurst = new TurnBurstController()
  const streamHint = createStreamHint(world, farModel)
  let prevEyeSpeedMps = 0

  // Reusable per-frame scratch containers to keep `frame()` allocation-free.
  const eyeTrack = trackEye()
  const drivingNow: DrivingFrame = { kmh: 0, slip: 0, drifting: false }
  // The objects each frame is filled into, made once so that `frame()` allocates nothing (frame-scratch.ts).
  const {
    heroMaskScratch,
    glowLookScratch,
    drivingOpticsScratch,
    atmosphereOpticsScratch,
    eyeWasScratch,
    taaPrevEyeScratch,
    hwUiSizeScratch,
    taaPrevFwdScratch,
    frustumScratch,
    canvasSizeScratch,
    sunTendTimingScratch,
    taaTimingScratch,
    sceneInputScratch,
    overlayInputScratch,
    combatOpticsPacedScratch,
    taaInputScratch,
    froxelApplyScratch,
    portalMaskUvMaxScratch,
    portalMaskUvClampScratch,
    portalMaskScratch,
    settlerSample,
  } = createFrameScratch(clock, shown.rawSun, getActiveTier())
  let eyeWasValid = false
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
  let removeVisibilityListeners: (() => void) | null = null
  if (typeof document !== 'undefined') {
    const onVisibility = () => {
      if (loopDestroyed || isLost()) return
      if (document.hidden) {
        // Release screen-sized GPU targets when backgrounded on phone so iOS jetsam is less likely to reclaim the tab (#1733).
        if (phone && !bursting && hiddenWarmupPending === 0) {
          releaseScreenTargets?.()
          taaPrevValid = false
        }
        return
      }
      const now = performance.now()
      frameClock.resumed = true
      frameClock.last = now
      frameRan = now
      world.resetWatchdog(now)
      if (getTicking() && getTickSentAt() > 0) setTickSentAt(now)
      // WebKit/iOS can invalidate the WebGPU canvas swapchain while backgrounded even when the device survives.
      try { context.configure({ device, format: gpu.format, alphaMode: getPortalAlpha() ? 'premultiplied' : 'opaque' }) } catch { /* handled on draw or device.lost */ }
    }
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) onVisibility() }
    document.addEventListener('visibilitychange', onVisibility)
    globalThis.addEventListener?.('pageshow', onPageShow)
    removeVisibilityListeners = () => {
      document.removeEventListener('visibilitychange', onVisibility)
      globalThis.removeEventListener?.('pageshow', onPageShow)
    }
  }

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
    indoors: false,
    budget: 16.67,
    samplingCost: false,
    resetInProgress: false,
    telemetry: null as Recorder | null,
    ph: null as PlayHooks | null,
    interiorSys: null as InteriorSystem | null,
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
      if (!pacing.due(now)) return false
      paceProbe.frameStart(now)
      streamProbe.frameStart(now, world.stats)
      const began = mark = performance.now()
      timeline.begin(began)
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
      if (hsm.opaqueCover && hiddenWarmupPending === 0) {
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
      // A frame the page draws (a refresh the pacer let go by returned above): what a check counts and times (`engine.frames`, `engine.frameAt`).
      drawnFrames++
      drawnAt = now
      // Whether the frame clock times this frame: when its last reading is back, and, where every pass is stamped, on one
      // frame in three at most. (A GPU quick enough to answer before the next frame had the clock time every frame and
      // the stamps none, so the governor's whole cost stopped: #941.) Every pass begun from here to the frame's submit
      // is stamped (gpu-frame-cost.ts) unless the clock times this frame.
      clockFrame = Boolean(clock && !clock.busy) && !(frameCost?.on && sinceClockFrame < 2)
      sinceClockFrame = clockFrame ? 0 : sinceClockFrame + 1
      const samplingCost = Boolean(frameCost?.begin(clockFrame || off.has('frameCost')))
      const { gap, dt, discontinuity } = stepFrameClock(frameClock, now, nowResting, wasResting)
      if (discontinuity) pacing.resetClock()
      pacing.advance(gap, engineFrame)
      frameMs = frameClock.frameMs; screenMs = frameClock.screenMs; fastestMs = frameClock.fastestMs
      for (const each of watchers) each(gap)
      telemetry?.frame(dt, gap, now, rawPerfScratch)
      // Riding a thing, the eye goes where it goes; otherwise where the keys take it.
      const ph = getPlayHooks()
      if (!headlessSession) controls.poll?.(dt)
      const farLink = ph?.getFar() ?? null
      const isShared = Boolean(farLink ?? joined)
      hsm.setShared(isShared)
      const menuPaused = isMenuPaused()
      simClock.setShared(isShared, farLink?.clock ?? null, now)
      simClock.setPaused(menuPaused, now)
      playClock.hold(menuPaused && !isShared, now)
      getEars()?.setPaused(hsm.audioPaused)
      if (wasMenuPaused && !menuPaused && getTicking() && getTickSentAt() > 0) setTickSentAt(began)
      wasMenuPaused = menuPaused
      const budget = governorBudgetMs(pacing)
      const interiorSys = getInteriorSys()
      const resetInProgress = isResetInProgress()
      const shot = getShot()
      if (!menuPaused) {
        shot?.before?.()
        ph?.drawAhead(now)
        if (!resetInProgress && !interiorSys?.frame(dt) && !(ph?.alive.frame(dt) ?? false) && !(ph?.carEntry?.frame(dt) ?? false) && !(ph?.me.frame(dt) ?? false)) walk(dt)
        ph?.beforeStunts?.(dt, resetInProgress)
        ph?.stuntHud.frame(dt)
        getPhoneOs()?.frame(dt)
        shot?.after(dt)
        // What the thread held of this interval (the last frame's own work, and how long after its refresh this one
        // began: a long task), and whether the world is still arriving: the governor learns nothing from either (#941).
        const arriving = !(seen.near > 0) || now - seen.near < 3000 || resetInProgress || getResetWarmFrames() > 0 || now - lastColdShadeDrawAt < coldShadeGuardMs
        // (The last frame's own work goes beside it: only that says the thread had a hand in a late frame, since a
        // frame also begins long after its refresh when it is the GPU that is behind.)
        if (!discontinuity) steer(budget, gap, nowResting, lastWorkMs + Math.max(0, began - now), arriving, lastWorkMs)
        // The spells first (#226), by the wall's clock: how fast the world goes this frame, and what they do to the eye.
        ph?.stepSpells(dt)
      } else {
        controls.turn()
      }
      /** How fast the world goes this frame (`SimClock` single source of truth). */
      const worldRate = ph ? ph.worldPace() : simClock.rate
      const indoors = Boolean(interiorSys?.active)
      // The features' frame (feature-registry.ts): written in place, then each feature's fixed steps and tick.
      {
        const f = engineFrame, tel = ph?.alive.telemetry ?? null
        f.now = now; f.seconds = (now - started) / 1000; f.dt = dt; f.worldRate = worldRate
        f.eye[0] = pose.x * M; f.eye[1] = pose.y * M; f.eye[2] = pose.z * M
        const ev = discontinuity ? (eyeTrack.reset(), eyeTrack.update(f.eye[0], f.eye[2], now)) : eyeTrack.update(f.eye[0], f.eye[2], now)
        f.eyeVelocity[0] = ev[0]; f.eyeVelocity[1] = ev[1]
        if (tel) { drivingNow.kmh = tel.kmh; drivingNow.slip = tel.slip; drivingNow.drifting = tel.drifting; f.driving = drivingNow } else f.driving = null
        f.rain = march.rain; f.dark = march.lights; f.indoors = indoors
        // The darkroom podium stage holds the page's features (the delivery shift, racing) still, as it did before the registry (#584).
        if (!podiumActive && !menuPaused) features.tick()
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
      const v = view(), to = fitOrDrain ? fitOrDrain(inBurst !== true) : fit()
      if (!to) {
        // Orientation re-fit on phone destroyed old targets and is draining the GPU queue for ~1 frame before allocating (#1733).
        drawnFrames = Math.max(0, drawnFrames - 1)
        taaPrevValid = false
        timeline.end('paused', performance.now())
        return false
      }
      // How fast the eye goes, metres a second.
      const eyeSpeed = eyeWasValid ? Math.hypot(v.eye[0] - eyeWasScratch[0], v.eye[1] - eyeWasScratch[1], v.eye[2] - eyeWasScratch[2]) / M / Math.max(dt, 1e-3) : 0
      eyeWasScratch[0] = v.eye[0]; eyeWasScratch[1] = v.eye[1]; eyeWasScratch[2] = v.eye[2]; eyeWasValid = true
      march.roofed = roomedBy(dt, eyeSpeed)
      getStaff()?.frame(v)
      getEars()?.frame(v.eye, pose.yaw, menuPaused ? 0 : dt)
      if (!menuPaused) {
        ph?.getMagic()?.step(dt)
        ph?.grip.frame()
        ph?.ownHold(v)
      }
      lap('steer')
      const streetLife = getStreetLife()
      const neighborhood = getNeighborhood()
      // (Never last frame's: their skins may have been released since.)
      streetMeshCars = EMPTY_STREET_MESH_CARS
      if (!resetInProgress) {
        if (!indoors) {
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
          // Posed now, so the wheels stepped below and the meshes drawn this frame agree.
          streetMeshCars = streetLife ? streetLife.meshCars(v) : EMPTY_STREET_MESH_CARS
          // Generated cars drawn as their HSK1 meshes (#961, `?huskCar=` / `?huskCars=`): after meshCars, which shows every voxel look again.
          const husk = huskStreet()
          if (husk) {
            if (off.has('husk')) {
              husk.clear?.()
            } else {
              streetLifeForHusk = streetLife ?? null
              aliveForHusk = ph?.alive ?? null
              try { husk.collectAll(collectHuskCars, v, to.size[0], to.size[1]) } finally { streetLifeForHusk = null; aliveForHusk = null }
            }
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
      const worldEye = eyeFine(interiorSys?.streetAnchor ?? getAhead() ?? v.eye)
      if (bayOn && !podiumActive && !indoors && !resetInProgress && (ph?.alive.wheelDrive || world.raceLine || eyeSpeed >= 10)) {
        streamHint.follow(now, v, mapSys?.data ?? null, engineFrame.eyeVelocity, ph?.alive.wheelDrive)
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
      world.update(worldEye)
      if (!podiumActive && seen.near > 0 && now - seen.near >= 3000 && !resetInProgress && getResetWarmFrames() === 0) {
        const newlyLate = world.auditFrustumLateness(worldEye)
        if (newlyLate > 0) telemetry?.recordLateSectorInFrustum(newlyLate, worldEye)
      }
      lap('update')
      // While the opaque loading overlay covers the canvas before `seen.near`, keep feeding sector workers every rAF
      // but throttle invisible WebGPU raymarching to ~4 Hz so the GPU & compositor stay free for the podium video and
      // sector uploads; draw immediately during hidden warmup frames or as soon as the opening frustum is ready (#840, #1611).
      const cover = seen.first > 0 && !podiumActive ? document.getElementById('loading') : null
      if (hiddenWarmupPending > 0) {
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
      prepared.gap = gap
      prepared.dt = dt
      prepared.podiumActive = podiumActive
      prepared.nowResting = nowResting
      prepared.worldRate = worldRate
      prepared.indoors = indoors
      prepared.budget = budget
      prepared.samplingCost = samplingCost
      prepared.resetInProgress = resetInProgress
      prepared.telemetry = telemetry
      prepared.ph = ph
      prepared.interiorSys = interiorSys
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
      now, began, gap, dt, podiumActive, nowResting, worldRate, indoors,
      budget, samplingCost, resetInProgress, telemetry, ph, interiorSys,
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
      if (!indoors) {
        getDebris()?.step(dt * worldRate, groundAtFloor)
        if (bayOn && FURNITURE_ON) {
          furniture.step(dt * worldRate, v.eye, kindAt, heldAt, surfaceAt, crackle)
          if (furnitureView()) streetNames.step(v.eye[0], v.eye[2])
        }
        ph?.gathering.step(dt * worldRate)
        smokeRef?.step(dt * worldRate)
        if (rewind && smokeRef) smokeRef.setClock(rewind.clock)
        getRoadTracks()?.step(dt * worldRate)
        if (!off.has('wheels') && carWheelsRef && ph) carWheelsRef.step(dt * worldRate, ph.wheelVehicles(), ph.groundUnder)
      }
      lap('step')
      // A 128 m survey follows the camera in 10 m / 12 m strides. During live play, run roadFinish /
      // roadField / wallField off the synchronous rAF path (time-sliced post-frame + double-buffered upload, #1617).
      const surveyActive = bayOn && !indoors && !podiumActive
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
      sunRoom.most = sunMost(budget, moving)
      const sunDrew = sunRoom.drew = indoors ? 0 : march.tend(encoder, v, world.wholeFrom(), sunRoom.most, timed ? sunTendTimingScratch : undefined)
      if (!indoors && giSunPending && sunDrew === 0) {
        giSunPending = false
        sceneRenderer.bumpGiForceFull()
        sceneRenderer.giSvgfReset = true
      }
      if (moving) sunRoom.owed -= sunDrew * sunRoom.tileMs
      lap('tend')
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
      const extView = indoors ? (interiorSys?.exteriorView(v, 1) ?? v) : v

      sceneInputScratch.encoder = encoder
      sceneInputScratch.to = to
      sceneInputScratch.v = v
      sceneInputScratch.extView = extView
      sceneInputScratch.flags = flags
      sceneInputScratch.dt = dt
      sceneInputScratch.now = now
      sceneInputScratch.worldRate = worldRate
      sceneInputScratch.indoors = indoors
      sceneInputScratch.podiumActive = podiumActive
      sceneInputScratch.cameraCut = cameraCut
      sceneInputScratch.timed = timed
      sceneInputScratch.timedPhase = timedPhase
      sceneInputScratch.timedBase = timedBase
      sceneInputScratch.timedPace = timedPace
      sceneInputScratch.streetMeshCars = streetMeshCars
      sceneInputScratch.resetInProgress = isResetInProgress()
      const sceneOut = sceneRenderer.renderScenePass(sceneInputScratch)

      const upscaleMode = getUpscaleMode()
      const pillars = getPillars()
      const lowTierNow = pacing.tier === 'phone' || activeTierNow === 'min'
      const rawGlowLook = pillars?.glowLookForFrame((now - started) / 1000) ?? null
      // Attach tracked hero vehicle chassis OBB so velocity blur keeps the player car razor-crisp while wheels & world streak (#1567).
      // Mobile / Low and tiers with `motionBlur: false` skip velocity blur cleanly unless explicitly enabled by the player (#1600).
      const dvNow = ph?.alive.drivingVisuals ?? null
      const suppressMotionBlur = lowTierNow || (!activeSpecNow.motionBlur && !getUserSetMotionBlur?.())
      let glowLook = rawGlowLook
      if (rawGlowLook && ((suppressMotionBlur && (rawGlowLook.motionBlur ?? 0) > 0) || (dvNow && !ph?.alive.inside && (rawGlowLook.motionBlur ?? 0) > 0.001))) {
        glowLookScratch.theme = rawGlowLook.theme
        glowLookScratch.buffers = rawGlowLook.buffers
        glowLookScratch.worldAnchor = rawGlowLook.worldAnchor
        glowLookScratch.motionBlurMaxPx = rawGlowLook.motionBlurMaxPx
        glowLookScratch.reducedMotion = rawGlowLook.reducedMotion
        glowLookScratch.cameraCut = rawGlowLook.cameraCut
        glowLookScratch.dof = rawGlowLook.dof
        glowLookScratch.inkScale = rawGlowLook.inkScale
        glowLookScratch.exposureEv = rawGlowLook.exposureEv
        glowLookScratch.albedoPreserveBloom = rawGlowLook.albedoPreserveBloom
        glowLookScratch.letterbox = rawGlowLook.letterbox
        glowLookScratch.time = rawGlowLook.time
        glowLookScratch.cityLamps = rawGlowLook.cityLamps
        if (suppressMotionBlur) {
          glowLookScratch.motionBlur = 0
          glowLookScratch.view = rawGlowLook.view
          glowLookScratch.aspect = rawGlowLook.aspect
          glowLookScratch.heroMask = null
        } else {
          heroMaskScratch.center = dvNow!.center
          heroMaskScratch.right = dvNow!.right
          heroMaskScratch.up = dvNow!.up
          heroMaskScratch.forward = dvNow!.forward
          heroMaskScratch.halfExtents = dvNow!.halfExtents
          heroMaskScratch.wheels = dvNow!.wheels
          glowLookScratch.motionBlur = rawGlowLook.motionBlur
          glowLookScratch.view = v
          glowLookScratch.aspect = sceneOut.aspect
          glowLookScratch.heroMask = heroMaskScratch as HeroChassisMask
        }
        glowLook = glowLookScratch
      }
      const overlayAuxNeeded = Boolean(isLookCompositeActive(glowLook) || isDofActive(glowLook))
      let heroFrame: HeroFrame | undefined
      let reflectedHeroFrame: HeroFrame | undefined
      let drewPieces = false
      let froxelFogRan = false
      let deferredFroxelSkyWeight: number | null = null
      if (!sceneOut.inSpace) {
        overlayInputScratch.encoder = encoder
        overlayInputScratch.to = to
        overlayInputScratch.view = v
        overlayInputScratch.overlayTemporal = sceneOut.overlayTemporal
        overlayInputScratch.seconds = sceneOut.seconds
        overlayInputScratch.dt = dt
        overlayInputScratch.worldRate = worldRate
        overlayInputScratch.qualityTier = activeTierNow
        overlayInputScratch.qualitySpec = activeSpecNow
        const gx = v.eye[0], gz = v.eye[2]
        const hasGroundAtEye = !indoors && heldAt(gx, gz)
        overlayInputScratch.groundY = hasGroundAtEye ? groundAtFloor(gx, gz) : undefined
        if (hasGroundAtEye && heldAt(gx + 80, gz) && heldAt(gx - 80, gz) && heldAt(gx, gz + 80) && heldAt(gx, gz - 80)) {
          const sx = Math.abs(groundAtFloor(gx + 80, gz) - groundAtFloor(gx - 80, gz)) / 160
          const sz = Math.abs(groundAtFloor(gx, gz + 80) - groundAtFloor(gx, gz - 80)) / 160
          overlayInputScratch.groundSlope = sx > sz ? sx : sz
        } else {
          overlayInputScratch.groundSlope = 0
        }
        overlayInputScratch.aspect = sceneOut.aspect
        overlayInputScratch.flags = flags
        overlayInputScratch.indoors = indoors
        overlayInputScratch.podiumActive = podiumActive
        overlayInputScratch.podiumDarkroom = sceneOut.podiumDarkroom
        overlayInputScratch.studioDarkBackdrop = sceneOut.studioDarkBackdrop
        overlayInputScratch.isDebugOrPlain = sceneOut.isDebugOrPlain
        overlayInputScratch.cameraCut = cameraCut
        overlayInputScratch.taaActive = sceneOut.taaActive
        overlayInputScratch.overlayAuxNeeded = overlayAuxNeeded
        overlayInputScratch.taaReset = sceneOut.taaReset
        overlayInputScratch.upscaleActive = sceneOut.upscaleActive
        overlayInputScratch.upscaleMode = upscaleMode
        overlayInputScratch.jitter = sceneOut.jitter
        overlayInputScratch.fogLvl = sceneOut.fogLvl
        overlayInputScratch.overcast = sceneOut.overcast
        overlayInputScratch.goldenHaze = sceneOut.goldenHaze
        overlayInputScratch.twilight = sceneOut.twilight
        overlayInputScratch.dayFade = sceneOut.dayFade
        overlayInputScratch.physSun = sceneOut.physSun
        overlayInputScratch.skyLutActive = sceneOut.skyLutActive
        overlayInputScratch.giActive = sceneOut.giActive
        overlayInputScratch.skyExposure = sceneOut.skyExposure
        overlayInputScratch.aerialStrength = sceneOut.aerialStrength
        overlayInputScratch.shownDirect = shown.direct
        overlayInputScratch.shownLow = shown.low
        overlayInputScratch.lampPhases = sceneOut.lampPhases
        overlayInputScratch.drawPeople = sceneOut.drawPeople
        overlayInputScratch.catenaryWanted = sceneOut.catenaryWanted
        overlayInputScratch.froxelFogActive = sceneOut.froxelFogActive
        overlayInputScratch.contactShadowsActive = sceneOut.contactShadowsActive
        overlayInputScratch.timedBase = timedBase
        overlayInputScratch.timedPace = timedPace
        overlayInputScratch.streetMeshCars = streetMeshCars
        overlayInputScratch.activeProbe = sceneOut.activeProbe
        const overlayOut = getOverlayRenderer().draw(overlayInputScratch as OverlayFrameInput)
        heroFrame = overlayOut.heroFrame
        reflectedHeroFrame = overlayOut.reflectedHeroFrame
        drewPieces = overlayOut.drewPieces
        sceneRenderer.lastCatenaryActive = overlayOut.lastCatenaryActive
        froxelFogRan = overlayOut.froxelFogRan
        deferredFroxelSkyWeight = overlayOut.deferredFroxelSkyWeight
      }

      // The Cleave's seam and point and time's motes, over everything; then what they do to the whole picture (glow.ts).
      const fxNow = ph ? ph.drawSpells(encoder, to, v, (now - started) / 1000) : null
      let blitSrc: GlowSource = to
      let taaRan = false
      const taaPass = getTaaPass()
      const froxelFog = getFroxelFog()
      const foldRcasIntoGlow = !off.has('glow')
      let glowRcasSharp = 0
      if (sceneOut.upscaleActive && taaPass) {
        paceRan(PACE_GPU_POST_FX)
        canvasSizeScratch[0] = canvas.width
        canvasSizeScratch[1] = canvas.height
        taaInputScratch.color = to.color
        taaInputScratch.depth = to.depth
        taaInputScratch.velocity = march.velocityView
        taaInputScratch.vis0 = march.vis0View
        taaInputScratch.vis1 = march.vis1View
        taaInputScratch.surfaceAux = march.surfaceAuxView
        taaInputScratch.disableDemod = sceneRenderer.lastFroxelFogActive && deferredFroxelSkyWeight === null
        taaInputScratch.renderSize = to.size
        taaInputScratch.allocSize = to.allocSize
        taaInputScratch.outputSize = canvasSizeScratch
        taaInputScratch.jitter = sceneOut.jitter
        taaInputScratch.view = v
        taaInputScratch.prevView = sceneOut.overlayTemporal.prevView
        taaInputScratch.prevAspect = sceneOut.overlayTemporal.prevAspect
        taaInputScratch.marchScale = FINE
        taaInputScratch.exposureBuffer = foldRcasIntoGlow ? blit.exposureBuffer : null
        taaInputScratch.reset = sceneOut.taaReset
        taaInputScratch.dt = dt
        const rawSharp = getTaaSharpness()
        // Fold RCAS into glow's final composite so TAA skips sharpTex and the separate output-res fsr-rcas pass (#1182).
        taaInputScratch.sharpness = foldRcasIntoGlow ? 0 : rawSharp
        if (foldRcasIntoGlow && rawSharp > 1e-4) {
          const upRatio = Math.max(canvas.width / Math.max(1, to.size[0]), canvas.height / Math.max(1, to.size[1]))
          const st = Math.max(0, Math.min(1, (upRatio - 1.05) / 0.80))
          const scaleBoost = 1 + 0.28 * st * st * (3 - 2 * st)
          glowRcasSharp = Math.max(0, Math.min(1, rawSharp * scaleBoost))
        }
        taaInputScratch.mode = upscaleMode === 'easu' ? 'easu' : 'tsr'
        // (`engine.off` `tsrPrepared` / `tsrLegacy`: the other resolve path, to cost one against the other in one page.)
        taaInputScratch.prepared = off.has('tsrPrepared') ? true : off.has('tsrLegacy') ? false : undefined
        const resolvedView = taaPass.resolve(
          encoder,
          taaInputScratch,
          timedBase || timedPace ? taaTimingScratch : undefined,
        )
        if (deferredFroxelSkyWeight !== null && froxelFog) {
          froxelApplyScratch.target = resolvedView
          froxelApplyScratch.format = 'rgba16float'
          froxelApplyScratch.depth = to.depth
          froxelApplyScratch.farDepth = farModel.depth
          froxelApplyScratch.viewportSize = canvasSizeScratch
          froxelApplyScratch.skyWeight = deferredFroxelSkyWeight
          froxelApplyScratch.view = v
          froxelApplyScratch.aspect = sceneOut.aspect
          froxelFog.apply(encoder, froxelApplyScratch)
        }
        const cap = taaPass.stats().capacity
        taaGlowSrc.texture = taaPass.texture
        taaGlowSrc.color = resolvedView
        taaGlowSrc.size[0] = canvas.width; taaGlowSrc.size[1] = canvas.height
        taaGlowSrc.allocSize[0] = cap[0]; taaGlowSrc.allocSize[1] = cap[1]
        taaGlowSrc.bloomSize[0] = to.size[0]; taaGlowSrc.bloomSize[1] = to.size[1]
        taaGlowSrc.bloomAllocSize[0] = to.allocSize[0]; taaGlowSrc.bloomAllocSize[1] = to.allocSize[1]
        blitSrc = pillars ? pillars.applyFrameInterp(encoder, taaGlowSrc, to.size, to.allocSize, canvasSizeScratch, sceneOut.taaReset) : taaGlowSrc
        taaRan = true
        if (sceneOut.taaActive) sceneRenderer.taaFrame++
        sceneRenderer.taaNeedsReset = false
      } else {
        gpuTimes.clearTaa()
      }
      sceneRenderer.taaWasActive = sceneOut.taaActive
      taaPrevEyeScratch[0] = v.eye[0]; taaPrevEyeScratch[1] = v.eye[1]; taaPrevEyeScratch[2] = v.eye[2]
      taaPrevFwdScratch[0] = v.forward[0]; taaPrevFwdScratch[1] = v.forward[1]; taaPrevFwdScratch[2] = v.forward[2]
      taaPrevTanHalf = v.tanHalf
      taaPrevValid = true
      taaPrevFlags = flags; taaPrevMaps = march.maps; taaPrevUnder = march.under
      if (indoors || pose.y > spaceY) {
        sceneRenderer.prevOverlayValid = false
      } else {
        sceneRenderer.recordPrevOverlayView(v, to.size[0] / Math.max(1, to.size[1]))
      }
      easeMood(Math.min(nowResting ? gap : frameMs, 100) / 1000, getGrade())
      const portalAlpha = getPortalAlpha()
      const texBegan = performance.now()
      let backbufferView: GPUTextureView
      try {
        backbufferView = context.getCurrentTexture().createView()
      } catch {
        context.configure({ device, format: gpu.format, alphaMode: portalAlpha ? 'premultiplied' : 'opaque' })
        backbufferView = context.getCurrentTexture().createView()
      }
      const texEnd = performance.now()
      timeline.end('draw', texBegan)
      timeline.end('present', texEnd)
      const texMs = texEnd - texBegan
      let portalMask: PortalMask | null = null
      if (portalAlpha && march.screen.portal && march.screen.up > 0 && farModel.portalMask) {
        portalMaskUvMaxScratch[0] = to.size[0] / to.allocSize[0]
        portalMaskUvMaxScratch[1] = to.size[1] / to.allocSize[1]
        portalMaskUvClampScratch[0] = Math.max(0.5 / to.allocSize[0], (to.size[0] - 0.5) / to.allocSize[0])
        portalMaskUvClampScratch[1] = Math.max(0.5 / to.allocSize[1], (to.size[1] - 0.5) / to.allocSize[1])
        portalMaskScratch.view = farModel.portalMask
        portalMask = portalMaskScratch
      }
      if (!off.has('glow')) {
        // Reset eye adaptation strictly on real camera cuts/teleports (never on taaReset so walking out of interiors adapts smoothly).
        if (cameraCut) blit.resetAutoExposure()
        const glowNight = march.under || pose.y > spaceY ? 0 : 1 - march.day
        const rawCombatOptics = activeSpecNow.combatOptics !== 'off' && ph?.combatOptics && !off.has('combatOptics')
          ? ph.combatOptics(to, v, rainTime, glowNight)
          : null
        let combatOpticsNow: CombatOpticsInput | null = rawCombatOptics
        if (rawCombatOptics && activeSpecNow.combatOptics === 'paced' && (rawCombatOptics.adsBokeh ?? 0) > 0) {
          combatOpticsPacedScratch.view = rawCombatOptics.view
          combatOpticsPacedScratch.time = rawCombatOptics.time
          combatOpticsPacedScratch.depth = rawCombatOptics.depth
          combatOpticsPacedScratch.depthSize = rawCombatOptics.depthSize
          combatOpticsPacedScratch.night = rawCombatOptics.night
          combatOpticsPacedScratch.exposure = rawCombatOptics.exposure
          combatOpticsPacedScratch.adsBokeh = 0
          combatOpticsPacedScratch.adsFocusDepth = rawCombatOptics.adsFocusDepth
          combatOpticsPacedScratch.thermalMode = rawCombatOptics.thermalMode
          combatOpticsPacedScratch.reticle = rawCombatOptics.reticle
          combatOpticsPacedScratch.ambientRim = rawCombatOptics.ambientRim
          combatOpticsPacedScratch.hitPulse = rawCombatOptics.hitPulse
          combatOpticsPacedScratch.hitAngleRad = rawCombatOptics.hitAngleRad
          combatOpticsPacedScratch.suppression = rawCombatOptics.suppression
          combatOpticsPacedScratch.reducedFlash = rawCombatOptics.reducedFlash
          combatOpticsPacedScratch.wakes = rawCombatOptics.wakes
          combatOpticsPacedScratch.wakeCount = rawCombatOptics.wakeCount
          combatOpticsPacedScratch.emitters = rawCombatOptics.emitters
          combatOpticsPacedScratch.emitterCount = rawCombatOptics.emitterCount
          combatOpticsNow = combatOpticsPacedScratch
        }
        let drivingOpticsNow: DrivingOpticsInput | null = null
        if (activeSpecNow.drivingOptics !== 'off' && dvNow && !indoors && !podiumActive && !march.under && pose.y <= spaceY && !off.has('drivingOptics')) {
          const ds = typeof document !== 'undefined' ? document.documentElement.dataset : null
          const chromaRaw = ds?.vxChromatic
          const chromaticLevel: SpeedOpticsLevel = chromaRaw === 'off' || chromaRaw === 'low' || chromaRaw === 'high' ? chromaRaw : 'high'
          const reducedMotion = isReducedMotion()
          drivingOpticsScratch.night = glowNight
          drivingOpticsScratch.rain = march.rain
          drivingOpticsScratch.speedKmh = dvNow.kmh
          drivingOpticsScratch.boost = Math.max(dvNow.boostEnergy, getDriveEnergy() * 0.65)
          drivingOpticsScratch.chromaticLevel = chromaticLevel
          drivingOpticsScratch.reducedMotion = reducedMotion
          drivingOpticsScratch.surfaceAux = march.surfaceAuxView
          drivingOpticsScratch.lowTier = lowTierNow || activeSpecNow.drivingOptics !== 'full'
          drivingOpticsNow = drivingOpticsScratch
        }
        // Hot-asphalt heat mirage (#1568, #1600): Ultra `'full'` gpuFluids while driving (or `?mirage=1`),
        // keeping default standing `#1407` SF daylight frames and non-Ultra/Mobile/Low/reducedMotion at strictly 0 ms.
        let atmosphereOpticsNow: AtmosphereOpticsInput | null = null
        const reducedMotionAtmo = isReducedMotion()
        const forceMirage = query.get('mirage') === '1'
        const fastRoadHeat = activeSpecNow.gpuFluids === 'full' && dvNow && dvNow.kmh > 35 && march.day > 0.85 && shown.direct > 0.65 && march.rain < 0.01 && march.cloud < 0.15
        const mirageAllowed = !indoors && !podiumActive && !march.under && !lowTierNow && !reducedMotionAtmo && !off.has('mirage')
          && pose.y <= spaceY && (forceMirage || fastRoadHeat)
        if (mirageAllowed) {
          const groundHere = core.ground_at(Math.round(v.eye[0]), Math.round(v.eye[2]))
          const aboveGnd = Math.max(0, v.eye[1] - groundHere)
          if (aboveGnd < 95) {
            const sunHeat = forceMirage
              ? 0.85
              : Math.max(0, Math.min(1, (march.day - 0.80) / 0.20)) * Math.max(0, Math.min(1, (shown.direct - 0.55) / 0.45)) * (1 - march.cloud * 2.0)
            atmosphereOpticsScratch.heatMirage = Math.max(0, Math.min(0.85, sunHeat * 0.78))
            atmosphereOpticsScratch.time = rainTime
            atmosphereOpticsScratch.depthView = to.depth
            atmosphereOpticsScratch.depthSize = to.size
            atmosphereOpticsScratch.forward = v.forward
            atmosphereOpticsScratch.right = v.right
            atmosphereOpticsScratch.up = v.up
            atmosphereOpticsScratch.tanHalf = v.tanHalf
            atmosphereOpticsScratch.eyeAboveGroundCells = aboveGnd
            atmosphereOpticsScratch.disabled = false
            atmosphereOpticsNow = atmosphereOpticsScratch
          }
        }
        const underCover = march.rain > 0 && rainSheltered()
        blit(
          encoder,
          blitSrc,
          backbufferView,
          // Walk-ins stay in the street world. Shelter the player from the
          // screen-space streaks without switching off rain on the street.
          indoors || getWalkInSys()?.inside || march.under || pose.y > spaceY ? 0 : march.rain * (0.35 + 0.65 * march.day) * (ph?.alive.inside ? 0.45 : 1),
          rainTime,
          march.under ? UNDER_GRADE : realmLook.grade ?? getGrade(),
          glowNight,
          realmLook.tint,
          getDriveEnergy(),
          getDriveDrift(),
          fxNow,
          fxNow || ph?.me.scoped || combatOpticsNow || underCover ? to.depth : null,
          portalMask,
          glowLook,
          march.day,
          worldRate,
          shown.low,
          glowRcasSharp,
          ph?.me.scoped ? to.size : weaponHasScope(ph?.me.weapon?.anim?.tool) ? 'warm' : undefined,
          combatOpticsNow,
          underCover ? to.size : undefined,
          drivingOpticsNow,
          atmosphereOpticsNow,
        )
      }
      if (timed && clock) {
        encoder.resolveQuerySet(clock.set, 0, 18, clock.resolved, 0)
        encoder.copyBufferToBuffer(clock.resolved, 0, clock.read, 0, 144)
      }
      const hwUi = getHwUi?.()
      const drawUi = hwUi && !off.has('glow') && !off.has('hwui')
      if (!drawUi) frameCost?.resolve(encoder, getScale())
      const subBegan = performance.now()
      device.queue.submit([encoder.finish()])
      // Kick any pending off-rAF time-sliced road/wall survey stage only after GPU commands are submitted (#1617).
      surveyScheduler.kickAfterSubmit()
      // Submit the scene first. A failed UI pass must never invalidate the player's picture.
      const uiBegan = performance.now()
      if (drawUi) {
        hwUiSizeScratch[0] = canvas.width; hwUiSizeScratch[1] = canvas.height
        hwUi.submit(blitSrc, backbufferView, hwUiSizeScratch, blit.exposure())
      } else hwUi?.deactivate()
      // DOM measurement and encoding are CPU work, even after the scene submit.
      const uiEnd = performance.now()
      timeline.end('draw', subBegan)
      timeline.end('present', uiBegan)
      timeline.end('ui', uiEnd)
      const uiWorkMs = uiEnd - uiBegan
      if (drawUi && samplingCost && frameCost) {
        // Include the separately submitted UI passes. Keep the readback independent
        // of a rejected or empty UI command buffer. Only in-order GPUs sample here.
        const readback = device.createCommandEncoder({ label: 'frame-cost-readback' })
        frameCost.resolve(readback, getScale())
        device.queue.submit([readback.finish()])
      }
      frameCost?.submitted()
      if (clock) {
        // Piggyback on the existing timestamp-readback `mapAsync` fence with zero extra `onSubmittedWorkDone` IPC overhead.
        gpuInFlight = clock.busy ? Math.min(4, gpuInFlight + 1) : 1
      } else if (typeof device.queue.onSubmittedWorkDone === 'function') {
        const seq = ++gpuSubmitSeq
        if (!gpuFenceArmed && (frameMs > budget * 0.85 || (seq & 3) === 0)) {
          gpuFenceArmed = true
          gpuFenceSeq = seq
          void device.queue.onSubmittedWorkDone().then(onGpuFenceDone, onGpuFenceErr)
        } else if (gpuFenceArmed) {
          gpuInFlight = Math.min(4, gpuInFlight + 1)
        }
      } else {
        gpuInFlight = 0
      }
      heroFrame?.submitted()
      reflectedHeroFrame?.submitted()
      if ((podiumPicturePending === 'hero' && heroFrame) || (podiumPicturePending === 'pieces' && drewPieces)) {
        podiumPicturePending = null
        void device.queue.onSubmittedWorkDone().then(onPodiumPictured, onPodiumFailed)
      }
      const activeProbe: ActiveShaderProbe | null = sceneOut.activeProbe
      const shaderProbeGpu = getShaderProbeGpu()
      if (activeProbe && shaderProbeGpu) {
        const doneProbe = activeProbe
        const srgbSamples: [number, number, number][] = []
        try {
          const cw = Math.max(1, canvas.width), ch = Math.max(1, canvas.height)
          if (!probeSrgbCanvas || probeSrgbCanvas.width !== cw || probeSrgbCanvas.height !== ch) {
            probeSrgbCanvas = new OffscreenCanvas(cw, ch)
          }
          const ctx2d = probeSrgbCanvas.getContext('2d', { willReadFrequently: true })
          if (ctx2d) {
            ctx2d.drawImage(canvas, 0, 0)
            for (let i = 0; i < doneProbe.uvs.length; i++) {
              const [u, vv] = doneProbe.uvs[i]
              const sx = Math.max(0, Math.min(cw - 1, Math.floor(Math.max(0, Math.min(1, u)) * cw)))
              const sy = Math.max(0, Math.min(ch - 1, Math.floor(Math.max(0, Math.min(1, vv)) * ch)))
              const px = ctx2d.getImageData(sx, sy, 1, 1).data
              srgbSamples.push([px[0], px[1], px[2]])
            }
          }
        } catch { /* fallback zeros if canvas readback unavailable */ }
        void shaderProbeGpu.readback(doneProbe.uvs.length, srgbSamples).then(doneProbe.resolve, doneProbe.reject)
      }
      if (pose.y <= spaceY && !indoors) pillars?.afterSubmit(now, v, flags, (now - started) / 1000)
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
      over.frame(project, getPlayedHud()?.parts())
      interiorSys?.projectOverlay(project)
      getWalkInSys()?.projectOverlay(project)
      getSocial()?.frame()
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
        sampled.giRan = sceneOut.giRan
        // The pace phase comes between two of the clock's own (probe on only); they keep their order.
        if (timedPace) clock.paceTurn = false
        else { clock.phase = sceneOut.giRan ? ((clock.phase + 1) & 3) : 0; clock.paceTurn = paceOn() }
        void readMappedTimestampBuffer(gpuTimes.readbackOptions)
      }
      if (++frames % 15 === 0) {
        const s = world.stats
        over.status(`${saying ? `${saying} · ` : ''}${(1000 / frameMs).toFixed(0)} fps · march ${gpuTimes.gpuMs.toFixed(1)} ms at ${to.size[0]} x ${to.size[1]} · ${s.wanted ? `making ${s.wanted} sectors` : 'world made'} · ${(s.poolUsed / 262144).toFixed(0)} of ${(s.poolWords / 262144).toFixed(0)} MB${s.full ? ` · ${s.full} did not fit` : ''} · ${pose.x.toFixed(0)}, ${pose.y.toFixed(0)}, ${pose.z.toFixed(0)} m · ${getSpeed().toFixed(0)} m/s`)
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
      features.overlay()
      const overlayEnd = performance.now()
      timeline.end('overlay', overlayEnd)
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
      if (pacing.refreshKnown) autoDetectCtrl.onRefreshKnown(pacing.refreshHz)
      {
        const g = pacing.governor
        const settlerBudget = pacing.interval > 0 ? pacing.interval : pacing.refreshMs
        settlerSample.dtMs = gap
        settlerSample.eligible = Boolean(
          choice.setup !== 'custom' && !hasExplicitTier && !hasSavedTier && !fixed && !query.has('quality')
          && !navigator.webdriver && !document.hidden
          && (!first || first.engaged) && !hsm.opaqueCover && !globalThis.VW_LANDING && !podiumActive
          && !interiorSys?.active && !hsm.simPaused && !resetInProgress && getResetWarmFrames() === 0
          // (Streaming frames count once past the opening 3 s arrival window or where the governor reads the frame's whole
          // GPU cost: in a chase sectors arrive ahead of the car continually, and gating phones on `stale === 0` wiped
          // `floorMs` to zero during active driving, #941. Menus, landing, cold shaders and resets still clear on phones.)
          && seen.near > 0 && (now - seen.near >= 3000 || world.stats.stale === 0 || g.whole) && (now - lastColdShadeDrawAt > coldShadeGuardMs),
        )
        settlerSample.tier = getActiveTier()
        settlerSample.driving = g.role === 'drive'
        settlerSample.scale = g.scale
        settlerSample.floor = g.floor
        settlerSample.shed = g.shed
        settlerSample.clocked = g.clocked
        // (The frame's whole cost where the governor has it, #941; else the frame clock's march and fixed passes.)
        settlerSample.totalGpuMs = g.whole ? g.fixedMs + g.costPerScale2 * g.scale * g.scale : gpuTimes.gpuMs + fixedGpuMs()
        settlerSample.budgetMs = settlerBudget
        settlerSample.lateShare = g.lateShare
        settlerSample.workCpuMs = workCpuMs
        settlerSample.given = g.given
        settlerSample.whole = g.whole
        settlerSample.canLock30 = pacing.tier !== 'xr' && pacing.rate > 30
        autoDetectCtrl.tickSettler(settlerSample as AutoSettlerSample)
      }
      paceProbe.noteStructuralFrame(gap)
      paceProbe.notePeakInFlightPostBoot(gpu.pipelines.peakInFlightPostBoot)
      paceProbe.frameEnd(laps, engineFrame, drawnScale)
      streamProbe.frameEnd(device.queue, engineFrame.eye, sunRoom.drew)
      // Softly drain at most 1 background `'idle'` pipeline compile per 200 ms when frame CPU work < 10 ms (#1610).
      // Use `workCpuMs` (CPU frame work time) rather than rAF interval `frameMs` (~16.7 ms at 60 Hz) so 60 Hz displays drain cleanly.
      tickIdlePrewarm(device, { nowMs: now, frameMs: workCpuMs, isStopped: isLost, onDrained: deps.onIdlePrewarmDrained })
      if (hiddenWarmupPending > 0) {
        hiddenWarmupPending--
        hiddenWarmupDone++
        if (hiddenWarmupPending === 0) {
          const resolve = hiddenWarmupResolve
          hiddenWarmupResolve = null
          resolve?.(hiddenWarmupDone)
        }
      }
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

  /**
   * Debug only (#704, scripts/frame-ledger.mjs): `n` whole frames drawn back to back, with no screen refresh waited for,
   * and what each took, ms: `ms` until the GPU had done them all (the frame's cost at the device's own pace, the GPU's
   * where it is the slower), `cpuMs` on this thread. Chrome on a Mac cannot be made to draw past the refresh rate, so
   * a frame under a refresh long is timed this way or not at all. The screen's own frames wait meanwhile, and what was
   * handed to the GPU before is done first, so the burst's frames are all it has; each is drawn in a task of its own,
   * as a frame is, so its commands go to the GPU while the next is encoded. The world's time moves by what they took.
   */
  const burst = async (n = 24): Promise<BurstResult> => {
    // A lost device draws nothing, and its frames return at once: say so instead of timing them as 0 ms (#704).
    if (isLost()) return { frames: 0, ms: NaN, cpuMs: NaN, lost: getLostWhy() || 'lost' }
    const turn = new MessageChannel()
    const nextTask = () => new Promise<void>((done) => { turn.port1.onmessage = () => done(); turn.port2.postMessage(0) })
    bursting = true
    onBurstState?.(true)
    try {
      await device.queue.onSubmittedWorkDone()
      const t0 = performance.now()
      let cpu = 0
      for (let i = 0; i < n; i++) { const t = performance.now(); frame(t, true); cpu += performance.now() - t; await nextTask() }
      await device.queue.onSubmittedWorkDone()
      const lostNow = isLost()
      return { frames: n, ms: lostNow ? NaN : (performance.now() - t0) / n, cpuMs: cpu / n, lost: lostNow ? getLostWhy() || 'lost' : null }
    } finally { bursting = false; onBurstState?.(false); turn.port1.close() }
  }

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

  const runHiddenWarmupFrames = (count = 2): Promise<number> => {
    const want = Math.max(0, Math.floor(count))
    if (want === 0 || loopDestroyed || isLost()) return Promise.resolve(0)
    if (hiddenWarmupResolve) {
      const prev = hiddenWarmupResolve
      hiddenWarmupResolve = null
      prev(hiddenWarmupDone)
    }
    hiddenWarmupPending = want
    hiddenWarmupDone = 0
    return new Promise<number>((resolve) => {
      let pumpTimer: ReturnType<typeof setTimeout> | null = null
      const finish = (ran: number) => {
        if (pumpTimer !== null) { clearTimeout(pumpTimer); pumpTimer = null }
        resolve(ran)
      }
      hiddenWarmupResolve = finish
      // Fallback pump when the tab is hidden or rAF is throttled so hidden warmup frames still execute cleanly.
      const fallbackPump = () => {
        if (hiddenWarmupPending <= 0 || loopDestroyed || isLost()) {
          if (hiddenWarmupResolve === finish) {
            hiddenWarmupResolve = null
            hiddenWarmupPending = 0
            finish(hiddenWarmupDone)
          }
          return
        }
        if (document.hidden && !bursting && !hsm.frameSuspended) {
          if (prepareFrame(performance.now(), true)) renderPrepared()
        }
        if (hiddenWarmupPending > 0) pumpTimer = setTimeout(fallbackPump, 50)
      }
      pumpTimer = setTimeout(fallbackPump, 120)
    })
  }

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
    get streetMeshCars() { return streetMeshCars },
    get marksAsked() { return marksAsked },
    get gpuInFlight() { return gpuInFlight },
    get frameMs() { return frameMs },
    get screenMs() { return screenMs },
    get fastestMs() { return fastestMs },
    get gpuMs() { return gpuTimes.gpuMs },
    get totalGpuMs() { return gpuTimes.computeTotalGpuMs() },
    get gpuPassMs() { return gpuTimes.snapshotGpuPassMs() },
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
      if (hiddenWarmupResolve) {
        const resolve = hiddenWarmupResolve
        hiddenWarmupResolve = null
        hiddenWarmupPending = 0
        resolve(hiddenWarmupDone)
      }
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
