// Main render loop (`frame`), GPU timestamp frame clock, sun-map tile budget (`SUN_SHARE`, `sunMost`),
// TAA/TSR resolve, glow blit, readiness milestones (`seen`), `burst()`, and road marks loader
// extracted from `engine/page/main.ts` (#73, #140, #165, #255, #330, #450, #704, #840).
import { huskStreet, type HuskCarPose } from '../../../../../engine/page/husk-car.ts'
import { readMappedTimestampBuffer, type Gpu, type Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import type { AutoSettlerSample } from '../../../../../engine/page/auto-detect.ts'
import type { AutoDetectController } from '../../../../../engine/page/auto-detect-runtime.ts'
import type { RoadProfiles } from '../../../../../engine/page/marks.ts'
import { createSurveyScheduler } from '../../../../../engine/page/survey-scheduler.ts'
import { roadblocks, RoadGraphStreamPredictor } from '../../../../../engine/page/road-stream.ts'
import { TurnBurstController } from '../../../../../engine/page/stream-traversal.ts'
import { ON as BAY_ON, FURNITURE_ON, holds, marks as roadMarks, trackEye, warm, clearCorridor } from '../../../../../engine/page/bay.ts'
import { names as streetsNear } from '../bay.ts'
import { releaseBuffer } from '../../../../../engine/page/wasm.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { DrivingFrame, EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FroxelFogApplyParams, FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import { isDofActive, isLookCompositeActive, type GlowLookInput, type HeroChassisMask } from '../../../../../engine/page/looks.ts'
import type { AtmosphereOpticsInput, CombatOpticsInput, DrivingOpticsInput, GlowPass, GlowSource, PortalMask } from '../../../../../engine/page/glow.ts'
import type { SpeedOpticsLevel } from '../../../../../engine/page/hud-shell.ts'
import type { HwUiMount } from '../../../../../engine/page/hw-ui/mount.ts'
import { createFrameCost, createGpuPassBreakdown, passesInOrder, type FrameCost, type GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import type { GraphicsSetupChoice } from '../../../../../engine/page/graphics-setup.ts'
import type { HeroFrame } from '../../../../../engine/page/hero-mesh.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import { isReducedMotion, weaponHasScope } from '../../../../../engine/page/hud-shell.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { COUNT, HEAT, PICK, PLAIN, SUN_TILES_A_FRAME, bounded, type Marcher, type View } from '../../../../../engine/page/march.ts'
import type { MapSystem } from '../../../../../engine/page/minimap.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import { PACE_CLOCK_PHASE, PACE_GPU_POST_FX, paceClockWords, paceOn, paceProbe, paceRan } from '../../../../../engine/page/pace-probe.ts'
import { qualitySpecFor, REFRESH_MIN_MS, type QualitySpec, type QualityTier } from '../../../../../engine/page/perf-mode.ts'
import { tickIdlePrewarm } from '../../../../../engine/page/pipeline-registry.ts'
import type { PhoneOS } from '../../../../../engine/page/phone.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { Rewind } from '../../../../../engine/page/rewind.ts'
import type { ShaderProbeGpu } from '../../../../../engine/page/shader-probe.ts'
import type { SocialController } from '../../../../../engine/page/social.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import { createFrameClock, stepFrameClock, type FrameClock } from '../../../../../engine/page/steer.ts'
import { streamProbe } from '../../../../../engine/page/stream-probe.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture, furnitureView, type Crackle } from '../../../../../engine/page/street-furniture.ts'
import { createStreetNames } from '../../../../../engine/page/street-names.ts'
import type { TaaInput, TaaPass } from '../../../../../engine/page/taa.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import { playClock } from '../../../../../engine/page/play-clock.ts'
import { getActiveAppHsm, type AppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import { getActiveSimClock, type SimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { RealmLook, ShownLight } from '../../../../../engine/page/main/atmosphere.ts'
import { REST_MS, type CameraShot } from './camera.ts'
import type { OverlayFrameInput, OverlayRenderer } from './frame-overlays.ts'
import type { ActiveShaderProbe, ScenePassInput, SceneRenderer } from './frame-scene.ts'
import type { SunRoomStats } from './local-ui.ts'
import { M, type Core, type PlayHooks } from '../../../../../engine/page/main/types.ts'

declare global { var VW_LANDING: boolean | undefined }

/** Share of each moving frame's GPU budget reserved for sun shadow map tiles (#73). */
export const SUN_SHARE = 1 / 12

/**
 * Computes the governor's target frame budget (ms) from display/target pacing rather than observed `screenMs`,
 * so GPU-bound 70-88 ms rAF gaps never inflate `budget` and convince `res-governor` that 80 ms/frame is healthy.
 * `pacing.interval` is the mode's own frame: where the governor holds the pacer to a lower rate (`lockMs`, #941) the
 * budget is still the mode's, and the governor fits the picture to its own `paceMs`.
 */
export function governorBudgetMs(pacing: Pick<PacingFeature, 'interval' | 'refreshMs' | 'refreshKnown' | 'rate' | 'mode'>): number {
  const target = pacing.interval > 0 ? pacing.interval : pacing.refreshMs
  const lowLock = pacing.mode === 'quality' || (pacing.rate > 0 && pacing.rate <= 45)
  const cap = !pacing.refreshKnown && !lowLock ? 1000 / 60 + 0.01 : lowLock ? 1000 / 20 + 0.01 : 1000 / 30 + 0.01
  return Math.max(REFRESH_MIN_MS, Math.min(target, cap))
}

/** Scales post-boot column upload budget gently from 2.0 ms up to 3.25 ms during fast driving backlogs. */
export function worldTakeBudgetMs(eyeSpeed: number, wanted: number): number {
  if (!(eyeSpeed > 6) || wanted <= 8) return 2.0
  const speedShare = Math.min(1, (eyeSpeed - 6) / 24)
  const backlogShare = Math.min(1, (wanted - 8) / 48)
  return 2.0 + 1.25 * speedShare * backlogShare
}

const DEFAULT_SPACE_Y = 6_000
const UNDER_GRADE: readonly [number, number] = [1.25, 0.35]
const EMPTY_STREET_MESH_CARS: readonly StreetMeshCar[] = []
export const MENU_MODES: ReadonlySet<string> = new Set(['settings', 'race-menu', 'lobbies', 'feedback', 'connect', 'radio-picker'])

/** Whether any pause-gating menu mode is present anywhere in the input stack. */
export function hasMenuMode(controls: Pick<Input, 'top' | 'has'>): boolean {
  if (controls.has) {
    for (const name of MENU_MODES) if (controls.has(name)) return true
    return false
  }
  return MENU_MODES.has(controls.top)
}

/** GPU timestamp query set and double-buffered readback buffers shared by frame-loop, scene, and overlays. */
export interface FrameTimestampClock {
  readonly set: GPUQuerySet
  readonly resolved: GPUBuffer
  readonly read: GPUBuffer
  busy: boolean
  phase: number
  /** Whether the next frame timed is the pace phase's (only with the probe on). */
  paceTurn: boolean
}

/** Opening readiness timestamps (ms since navigation/page start). */
export interface SeenTimestamps {
  first: number
  near: number
  whole: number
}

/** Result returned by debug `burst(n)` timing batches. */
export interface BurstResult {
  readonly frames: number
  readonly ms: number
  readonly cpuMs: number
  readonly lost: string | null
}

type MutableTaaGlowSource = GlowSource & {
  texture: GPUTexture
  color: GPUTextureView
  size: [number, number]
  allocSize: [number, number]
  bloomSize: [number, number]
  bloomAllocSize: [number, number]
}

interface MutableOverlayFrameInput {
  encoder: GPUCommandEncoder
  to: Offscreen
  view: View
  overlayTemporal: OverlayFrameInput['overlayTemporal']
  seconds: number
  dt: number
  worldRate: number
  qualityTier: QualityTier
  qualitySpec: QualitySpec | undefined
  groundY: number | undefined
  groundSlope: number
  aspect: number
  flags: number
  indoors: boolean
  podiumActive: boolean
  podiumDarkroom: boolean
  studioDarkBackdrop: boolean
  isDebugOrPlain: boolean
  cameraCut: boolean
  taaActive: boolean
  overlayAuxNeeded: boolean
  taaReset: boolean
  upscaleActive: boolean
  upscaleMode: UpscaleMode
  jitter: readonly [number, number]
  fogLvl: number
  overcast: number
  goldenHaze: number
  twilight: number
  dayFade: number
  physSun: readonly [number, number, number]
  skyLutActive: boolean
  giActive: boolean
  skyExposure: number
  aerialStrength: number
  shownDirect: number
  shownLow: number
  lampPhases: number
  drawPeople: boolean
  catenaryWanted: boolean
  froxelFogActive: boolean
  contactShadowsActive: boolean
  timedBase: boolean
  timedPace: boolean
  streetMeshCars: readonly StreetMeshCar[]
  activeProbe: OverlayFrameInput['activeProbe']
}

interface MutablePortalMask {
  view: GPUTextureView
  uvMax: readonly [number, number]
  uvClamp: readonly [number, number]
}

export interface FrameLoopDeps {
  readonly query: Pick<URLSearchParams, 'get' | 'has'>
  readonly canvas: HTMLCanvasElement
  readonly context: GPUCanvasContext
  readonly gpu: Pick<Gpu, 'adapter' | 'format' | 'sceneFormat' | 'canTime' | 'faults' | 'pipelines'>
  readonly device: GPUDevice
  readonly hsm?: AppHsm
  readonly simClock?: SimClock
  /** When true, an external runtime (`createEngine`) owns rAF scheduling and `simClock.step` (#1506). */
  readonly externalDriver?: boolean
  /** Optional callback notifying the external engine driver when a `burst()` starts/ends so rAF ticks pause during bursts. */
  readonly onBurstState?: (active: boolean) => void
  readonly isLost: () => boolean
  readonly getLostWhy: () => string
  readonly getPortalAlpha: () => boolean
  readonly core: Pick<Core, 'ground_at' | 'surface4_at' | 'world_kind' | 'memory' | 'bay_road_epoch' | 'bay_road_field' | 'bay_road_field_words' | 'bay_sidewalks' | 'bay_sidewalk_words' | 'bay_marks_room' | 'bay_road_finish'>
  readonly world: World
  readonly march: Marcher
  readonly farModel: Far
  readonly nearLevels: World['levels']
  readonly askNowDefault: boolean
  readonly spaceY?: number
  readonly bayOn?: boolean
  readonly getSceneRenderer: () => SceneRenderer
  readonly getOverlayRenderer: () => OverlayRenderer
  readonly blit: GlowPass
  /** The hardware UI pass (#1360), drawn over the tone-mapped picture; null while off or not built. */
  readonly getHwUi?: () => HwUiMount | null
  readonly taaGlowSrc: MutableTaaGlowSource
  readonly getTaaPass: () => TaaPass | null
  readonly getTaaSharpness: () => number
  readonly getUpscaleMode: () => UpscaleMode
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly getShaderProbeGpu: () => ShaderProbeGpu | null
  readonly pacing: PacingFeature
  readonly choice: Pick<GraphicsSetupChoice, 'setup'>
  readonly fixed: boolean
  readonly clocked: boolean
  readonly hasExplicitTier: boolean
  readonly hasSavedTier: boolean
  readonly getActiveTier: () => QualityTier
  readonly getActiveSpec?: () => QualitySpec
  readonly getUserSetMotionBlur?: () => boolean
  readonly getScale: () => number
  readonly getFlags: () => number
  readonly fit: () => Offscreen
  readonly steer: (budget: number, gap: number, calm?: boolean, heldMs?: number, arriving?: boolean, workMs?: number) => void
  readonly shedding: (step: QualityStep) => boolean
  readonly fixedGpuMs: () => number
  readonly drawnScale: { renderScale: number; shed: number }
  readonly autoDetectCtrl: Pick<AutoDetectController, 'onRefreshKnown' | 'tickSettler'>
  readonly isPendingSettingsApply: () => boolean
  readonly pose: Pose
  readonly view: () => View
  readonly eyeFine: (at: readonly [number, number, number]) => readonly [number, number, number]
  readonly project: (at: readonly [number, number, number]) => [number, number] | null
  readonly walk: (dt: number) => void
  readonly getSpeed: () => number
  readonly controls: Input
  readonly over: Hud
  readonly first: { readonly engaged: boolean } | null
  readonly joined: unknown
  readonly headlessSession: boolean
  readonly podiumActive: boolean
  readonly getPodiumActive?: () => boolean
  readonly podiumHost: Pick<PodiumHost, 'pictured' | 'failed'> | undefined
  readonly arrivalAsked: boolean
  readonly getResting: () => boolean
  readonly setResting: (on: boolean) => void
  readonly restful: (now: number) => boolean
  readonly leaveLanding: () => void
  readonly getAhead: () => readonly [number, number, number] | null
  readonly getShot: () => CameraShot | null
  readonly getDriveEnergy: () => number
  readonly getDriveDrift: () => number
  readonly getPlayedHud: () => { parts(): readonly { left: number; top: number; right: number; bottom: number }[] } | null
  readonly shown: ShownLight
  readonly realmLook: RealmLook
  readonly getGrade: () => readonly [number, number]
  readonly easeMood: (dt: number, own?: readonly [number, number]) => void
  readonly started?: number
  readonly seen?: SeenTimestamps
  readonly off?: Set<string>
  readonly engineFrame: EngineFrame
  readonly features: { tick(): void; overlay(): void }
  readonly tempo: { rate: number }
  readonly carplay: Pick<CarPlayFeature, 'unit'>
  readonly rainSheltered: () => boolean
  readonly roomedBy: (dt: number, speed: number) => number
  readonly spoiled: Pick<Edit, 'box'>[]
  readonly getPlayHooks: () => PlayHooks | null
  readonly getInteriorSys: () => InteriorSystem | null
  readonly getWalkInSys: () => WalkInManager | null
  readonly getPhoneOs: () => PhoneOS | null
  readonly getRewind: () => Rewind | null
  readonly getSmoke: () => Puffs | null
  readonly getDebris: () => Crumbs | null
  /** The core as it is now: what holds the ground (bay.ts `holds`). */
  readonly getInner: () => object
  readonly getRoadTracks: () => Tracks | null
  readonly getCarWheels: () => Wheels | null
  readonly getStaff: () => Wand | null
  readonly getEars: () => ReturnType<typeof rawHearingFn> | null
  readonly getStreetLife: () => Street | null
  readonly getNeighborhood: () => Neighborhood | null
  readonly getSocial: () => SocialController | null
  readonly getPillars: () => PillarsLoop | null
  readonly getMapSys: () => MapSystem | null
  readonly getSettingsOpen: () => boolean
  readonly getTelemetry: () => Recorder | null
  readonly report: Pick<Report, 'notes'>
  readonly isMainSurveyReady: () => boolean
  readonly isResetInProgress: () => boolean
  readonly getResetWarmFrames: () => number
  readonly decResetWarmFrames: () => void
  readonly onIdlePrewarmDrained?: () => void
  readonly getTicking: () => boolean
  readonly getTickSentAt: () => number
  readonly setTickSentAt: (at: number) => void
  readonly afterDissolve: Promise<void>
  readonly firstPictured: () => void
  readonly nearPictured: () => void
  /** Returns true once the loading screen has been dismissed (`pipelines.loaderDismissed`, #1611). */
  readonly isLoaderDismissed?: () => boolean
  /** When true (playable SF under #1611), keep 360° L0/L1/L2 scheduling active from frame 0 while prioritizing frustum columns. */
  readonly fullBootFrustum?: boolean
}

export interface FrameLoopController {
  readonly started: number
  readonly clock: FrameTimestampClock | null
  /** The frame's whole GPU cost, every pass stamped (gpu-frame-cost.ts): null where the GPU does not draw passes in order, or has no clock to believe. */
  readonly frameCost: FrameCost | null
  /** Frames drawn since the page began (a refresh the pacer let go by is not one), and the display's time of the last, ms. */
  readonly drawnFrames: number
  readonly drawnAt: number
  readonly sunRoom: SunRoomStats
  readonly frameClock: FrameClock
  readonly watchers: Set<(gap: number) => void>
  readonly off: Set<string>
  readonly laps: Record<string, number>
  readonly spent: Record<string, number>
  readonly seen: SeenTimestamps
  readonly streetMeshCars: readonly StreetMeshCar[]
  readonly marksAsked: boolean
  readonly gpuInFlight: number
  readonly frameMs: number
  readonly screenMs: number
  readonly fastestMs: number
  readonly gpuMs: number
  readonly totalGpuMs: number
  readonly gpuPassMs: GpuPassBreakdown
  readonly marchMs: number
  readonly windowMs: number
  readonly cpuMs: number
  readonly lastRawCpuMs: number
  readonly lastLaps: Readonly<Record<string, number>>
  readonly workCpuMs: number
  readonly presentWaitMs: number
  readonly taaMs: number
  readonly gtaoMs: number
  readonly clusterLightsMs: number
  readonly dynShadowsMs: number
  readonly volCloudsMs: number
  readonly froxelFogMs: number
  readonly giMs: number
  readonly giCascadeMs: number
  readonly giTraceMs: number
  readonly giSvgfMs: number
  readonly soloSimTime: number
  readonly rainTime: number
  paused: boolean
  /** Aggregate render-pause state (`manual | graphics-probe | settings-apply`) for read-only render watchers. */
  readonly renderPaused: boolean
  /** Independent pause/suspend owner for the App Shell (#1367), never colliding with Graphics Auto-detect `paused`. */
  readonly shellSuspended: boolean
  setShellSuspended(on: boolean): void
  saying: string
  podiumPicturePending: 'hero' | 'pieces' | null
  sunMost(budget: number, moving: boolean): number
  isMenuPaused(): boolean
  markGiEditPending(): void
  markRoads(tries: number): void
  burst(n?: number): Promise<BurstResult>
  /** Renders `count` full frames behind the opaque loading cover (bypassing cover draw throttle) before camera handoff (#1611). */
  runHiddenWarmupFrames(count?: number): Promise<number>
  /** Runs the pre-render frame stage (HSM sync, paused/opaqueCover updates, simulation, world streaming). Returns true when ready for `renderPrepared()`. */
  prepareFrame(now: number, inBurst?: boolean): boolean
  /** Encodes and submits the WebGPU scene/overlay/post-fx passes prepared by `prepareFrame()`. */
  renderPrepared(): void
  frame(now: number, inBurst?: boolean): void
  start(): void
  /** Stops rAF, removes visibility listeners, and destroys GPU timestamp/frame-cost buffers (#1495). */
  destroy(): void
}

/**
 * Owns the GPU timestamp frame clock, sun-map tile budget, per-frame pacing/simulation/world update,
 * `SceneRenderer` + `OverlayRenderer` orchestration, TAA/TSR resolve, glow blit, timestamp readback,
 * opening readiness milestones (`seen`), `burst()`, and deferred road marks loading.
 * Pre-allocates all per-frame parameter structs and scratch containers for zero steady-state GC.
 */
export function createFrameLoop(deps: FrameLoopDeps): FrameLoopController {
  const {
    query, canvas, context, gpu, device, isLost, getLostWhy, getPortalAlpha,
    core, world, march, farModel, nearLevels, askNowDefault,
    getSceneRenderer, getOverlayRenderer, blit, getHwUi, taaGlowSrc,
    getTaaPass, getTaaSharpness, getUpscaleMode, getFroxelFog, getShaderProbeGpu,
    pacing, choice, fixed, clocked, hasExplicitTier, hasSavedTier,
    getActiveTier, getActiveSpec, getUserSetMotionBlur, getScale, getFlags, fit, steer, shedding, fixedGpuMs,
    drawnScale, autoDetectCtrl, isPendingSettingsApply,
    pose, view, eyeFine, project, walk, getSpeed, controls, over,
    first, joined, headlessSession, podiumActive: initialPodiumActive, getPodiumActive, podiumHost, arrivalAsked,
    getResting, setResting, restful, leaveLanding,
    getAhead, getShot, getDriveEnergy, getDriveDrift, getPlayedHud,
    shown, realmLook, getGrade, easeMood,
    engineFrame, features, tempo, carplay, roomedBy, rainSheltered, spoiled,
    getPlayHooks, getInteriorSys, getWalkInSys, getPhoneOs, getRewind,
    getSmoke, getDebris, getRoadTracks, getCarWheels, getStaff, getEars,
    getStreetLife, getNeighborhood, getSocial, getPillars, getMapSys,
    getSettingsOpen, getTelemetry, report,
    isMainSurveyReady, isResetInProgress, getResetWarmFrames, decResetWarmFrames,
    getTicking, getTickSentAt, setTickSentAt,
    afterDissolve, firstPictured, nearPictured,
    isLoaderDismissed, fullBootFrustum,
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

  let gpuMs = 0, marchMs = 0, windowMs = 0, frames = 0
  // The frame's whole GPU cost (gpu-frame-cost.ts, #941): every pass stamped, on a GPU that draws them in order and
  // whose clock the governor believes (`clocked`: not a phone's). `?framecost=0` leaves it out.
  const frameCost: FrameCost | null = clocked && query.get('framecost') !== '0' && passesInOrder((gpu.adapter as { info?: { vendor?: string } }).info)
    ? createFrameCost({
        device, isLost, faults: gpu.faults,
        // The governor's whole-cost sample: the frame's passes added up, of which the march's share (its last reading,
        // by the pixels) grows with the scale and the rest is taken as fixed.
        onCost: (at, sumMs) => { if (marchPerScale2 > 0) { pacing.governor.sample(at, marchPerScale2 * at * at, 0, sumMs); pacing.feed.sample(at, marchPerScale2 * at * at, 0, sumMs) } },
        onOff: (why) => { report.notes.push(`frame cost off: ${why}`) },
      })
    : null
  /** The march's last span over the scale it was drawn at, squared: ms at scale 1 (0 before the frame clock's first reading). */
  let marchPerScale2 = 0
  /** Frames drawn since the page began, and the display's time of the last one, ms. */
  let drawnFrames = 0, drawnAt = 0
  /** Hidden full-scene warmup frames requested behind the loading cover before camera handoff (#1611). */
  let hiddenWarmupPending = 0, hiddenWarmupDone = 0
  let hiddenWarmupResolve: ((ran: number) => void) | null = null
  /** Whether the frame clock times the frame being drawn, and the frames drawn since it last timed one. */
  let clockFrame = false, sinceClockFrame = 2
  let taaMs = 0, gtaoMs = 0, clusterLightsMs = 0, dynShadowsMs = 0, volCloudsMs = 0, froxelFogMs = 0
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
  const rawPerfScratch = { rawCpuMs: 0, laps: lastLaps }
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
  const predictor = new RoadGraphStreamPredictor()
  let lastYaw = 0, predictionAt = 0, warmAt = 0, warming = false
  let prevEyeSpeedMps = 0

  // Reusable per-frame scratch containers to keep `frame()` allocation-free.
  const eyeTrack = trackEye()
  const drivingNow: DrivingFrame = { kmh: 0, slip: 0, drifting: false }
  const heroMaskScratch: {
    center: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    forward: readonly [number, number, number]
    halfExtents: readonly [number, number, number]
    wheels: readonly (readonly [number, number, number, number])[]
  } = {
    center: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], halfExtents: [10, 7, 22], wheels: [],
  }
  const glowLookScratch: {
    theme?: GlowLookInput['theme']
    buffers?: GlowLookInput['buffers']
    view?: View | null
    aspect?: number
    worldAnchor?: GlowLookInput['worldAnchor']
    motionBlur?: number
    motionBlurMaxPx?: number
    heroMask?: HeroChassisMask | null
    reducedMotion?: boolean
    cameraCut?: boolean
    dof?: GlowLookInput['dof']
    inkScale?: number
    exposureEv?: number
    albedoPreserveBloom?: boolean
    letterbox?: number
    time?: number
    cityLamps?: boolean
  } = {}
  const drivingOpticsScratch: {
    night: number; rain: number; speedKmh: number; boost: number
    chromaticLevel: SpeedOpticsLevel; reducedMotion: boolean
    surfaceAux: GPUTextureView | null; lowTier: boolean
  } = {
    night: 0, rain: 0, speedKmh: 0, boost: 0,
    chromaticLevel: 'high', reducedMotion: false,
    surfaceAux: null, lowTier: false,
  }
  const atmosphereOpticsScratch: {
    heatMirage: number
    time: number
    depthView: GPUTextureView
    depthSize: readonly [number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    up: readonly [number, number, number]
    tanHalf: number
    eyeAboveGroundCells: number
    disabled: boolean
  } = {
    heatMirage: 0,
    time: 0,
    depthView: null as unknown as GPUTextureView,
    depthSize: [1, 1],
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 0.7,
    eyeAboveGroundCells: 20,
    disabled: true,
  }
  const eyeWasScratch: [number, number, number] = [0, 0, 0]
  let eyeWasValid = false
  const taaPrevEyeScratch: [number, number, number] = [0, 0, 0]
  const hwUiSizeScratch: [number, number] = [1, 1]
  const taaPrevFwdScratch: [number, number, number] = [0, 0, 1]
  let taaPrevValid = false
  let taaPrevTanHalf = 1
  let taaPrevFlags = -1
  let taaPrevMaps = true
  let taaPrevUnder = false
  const frustumScratch: {
    eye: readonly [number, number, number]
    forward: readonly [number, number, number]
    right: readonly [number, number, number]
    tanHalfX: number
  } = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], tanHalfX: 1 }
  const kindAt = (x: number, y: number, z: number) => core.world_kind(x, y, z)
  const heldAt = (x: number, z: number) => holds(deps.getInner(), x, z, x + 1, z + 1, 1)
  const streetNames = createStreetNames(furniture, streetsNear)
  const crackle: Crackle = (at, size, kind) => getEars()?.crackle(at, size, kind)
  const groundAtFloor = (x: number, z: number) => core.ground_at(Math.floor(x), Math.floor(z))
  /** Where the ground's surface is, which is what a thing lies on: its top cell is a cell lower, or more where a road is graded. */
  const surfaceAt = (x: number, z: number) => core.surface4_at ? core.surface4_at(Math.floor(x), Math.floor(z)) / 4 : core.ground_at(Math.floor(x), Math.floor(z)) + 1
  const clockWordsScratch = new BigUint64Array(18)
  const canvasSizeScratch: [number, number] = [1, 1]
  const sunTendTimingScratch: { querySet: GPUQuerySet; begin: number; end: number } | undefined = clock
    ? { querySet: clock.set, begin: 4, end: 5 }
    : undefined
  const taaTimingScratch: GPURenderPassTimestampWrites | undefined = clock
    ? { querySet: clock.set, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 }
    : undefined

  const sceneInputScratch: ScenePassInput = {
    encoder: null as unknown as GPUCommandEncoder,
    to: null as unknown as Offscreen,
    v: null as unknown as View,
    extView: null as unknown as View,
    flags: 0,
    dt: 0,
    now: 0,
    worldRate: 1,
    indoors: false,
    podiumActive: false,
    cameraCut: false,
    timed: false,
    timedPhase: -1,
    timedBase: false,
    timedPace: false,
    streetMeshCars: EMPTY_STREET_MESH_CARS,
  }
  const overlayInputScratch: MutableOverlayFrameInput = {
    encoder: null as unknown as GPUCommandEncoder,
    to: null as unknown as Offscreen,
    view: null as unknown as View,
    overlayTemporal: null as unknown as OverlayFrameInput['overlayTemporal'],
    seconds: 0,
    dt: 0,
    worldRate: 1,
    qualityTier: 'high',
    qualitySpec: undefined,
    groundY: undefined,
    groundSlope: 0,
    aspect: 1,
    flags: 0,
    indoors: false,
    podiumActive: false,
    podiumDarkroom: false,
    studioDarkBackdrop: false,
    isDebugOrPlain: false,
    cameraCut: false,
    taaActive: false,
    overlayAuxNeeded: false,
    taaReset: false,
    upscaleActive: false,
    upscaleMode: 'tsr',
    jitter: [0, 0] as readonly [number, number],
    fogLvl: 0,
    overcast: 0,
    goldenHaze: 0,
    twilight: 0,
    dayFade: 0,
    physSun: shown.rawSun,
    skyLutActive: false,
    giActive: true,
    skyExposure: 1,
    aerialStrength: 0,
    shownDirect: 1,
    shownLow: 0,
    lampPhases: 0,
    drawPeople: false,
    catenaryWanted: false,
    froxelFogActive: false,
    contactShadowsActive: false,
    timedBase: false,
    timedPace: false,
    streetMeshCars: EMPTY_STREET_MESH_CARS,
    activeProbe: null,
  }
  const combatOpticsPacedScratch: { -readonly [K in keyof CombatOpticsInput]: CombatOpticsInput[K] } = {
    view: null as unknown as View,
    time: 0,
    depth: null,
    depthSize: undefined,
    night: 0,
    exposure: undefined,
    adsBokeh: 0,
    adsFocusDepth: 0,
    thermalMode: 'off',
    reticle: null,
    ambientRim: 0,
    hitPulse: 0,
    hitAngleRad: 0,
    suppression: 0,
    reducedFlash: false,
    wakes: undefined,
    wakeCount: 0,
    emitters: undefined,
    emitterCount: 0,
  }
  const taaInputScratch: TaaInput = {
    color: null as unknown as GPUTextureView,
    depth: null as unknown as GPUTextureView,
    velocity: null as unknown as GPUTextureView,
    vis0: null,
    vis1: null,
    surfaceAux: null,
    disableDemod: false,
    renderSize: canvasSizeScratch,
    allocSize: canvasSizeScratch,
    outputSize: canvasSizeScratch,
    jitter: [0, 0],
    reset: false,
    dt: 0,
    sharpness: 0,
    mode: 'tsr',
  }
  const froxelApplyScratch: FroxelFogApplyParams = {
    target: null as unknown as GPUTextureView,
    format: 'rgba16float',
    depth: null as unknown as GPUTextureView,
    farDepth: null,
    viewportSize: canvasSizeScratch,
    skyWeight: 1,
  }
  const portalMaskUvMaxScratch: [number, number] = [1, 1]
  const portalMaskUvClampScratch: [number, number] = [1, 1]
  const portalMaskScratch: MutablePortalMask = {
    view: null as unknown as GPUTextureView,
    uvMax: portalMaskUvMaxScratch,
    uvClamp: portalMaskUvClampScratch,
  }
  // Pre-allocated mutable sample for `autoDetectCtrl.tickSettler` (zero per-frame GC allocation).
  const settlerSample: {
    dtMs: number; eligible: boolean; tier: QualityTier; driving: boolean
    scale: number; floor: number; shed: number; clocked: boolean
    totalGpuMs: number; budgetMs: number; lateShare: number; workCpuMs: number; given: boolean; whole: boolean; canLock30: boolean
  } = {
    dtMs: 0, eligible: false, tier: getActiveTier(), driving: false,
    scale: 1, floor: 0.5, shed: 0, clocked: false,
    totalGpuMs: 0, budgetMs: 16.67, lateShare: 0, workCpuMs: 0, given: false, whole: false, canLock30: false,
  }

  // In-flight timestamp readback metadata (guarded by `clock.busy` so at most one readback runs at a time).
  let tsSampledPhase = 0
  let tsSampledScale = 1
  let tsPaceFrame = 0
  let tsSunDrew = 0
  let tsWindowed = false
  let tsGtaoRan = false
  let tsTaaRan = false
  let tsClusterRan = false
  let tsDynShadowRan = false
  let tsVolCloudsRan = false
  let tsFroxelFogRan = false
  let tsGiRan = false
  const onClockDone = () => { if (clock) clock.busy = false; gpuInFlight = 0 }
  const onClockWords = (words: BigUint64Array) => {
    if (tsPaceFrame) paceClockWords(tsPaceFrame, tsSampledPhase, words)
    const [a, b, c, d, e, f, g0, g1, t0, t1, cl0, cl1, ds0, ds1, vc0, vc1, ff0, ff1] = words
    // What a tile of the sun's maps took, from the first of this frame's beginning to the last one's end (a query
    // nothing wrote keeps what it last read: counted only where tiles were drawn). Held to what a tile can be, so
    // one wild reading (a phone's clock gives them, raw-webgpu) neither stops the maps nor floods the frame.
    if (tsSunDrew > 0 && f > e) sunRoom.tileMs += (Math.max(0.05, Math.min(8, Number(f - e) / 1e6 / tsSunDrew)) - sunRoom.tileMs) * 0.2
    const sceneRenderer = getSceneRenderer()
    if (tsSampledPhase === 0) {
      if (tsGtaoRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; gtaoMs = gtaoMs ? gtaoMs + (ms - gtaoMs) * 0.2 : ms }
      if (tsTaaRan && t1 > t0) { const ms = Number(t1 - t0) / 1e6; taaMs = taaMs ? taaMs + (ms - taaMs) * 0.2 : ms }
      if (tsClusterRan && cl1 > cl0) { const ms = Number(cl1 - cl0) / 1e6; clusterLightsMs = clusterLightsMs ? clusterLightsMs + (ms - clusterLightsMs) * 0.2 : ms }
      if (tsDynShadowRan && ds1 > ds0) { const ms = Number(ds1 - ds0) / 1e6; dynShadowsMs = dynShadowsMs ? dynShadowsMs + (ms - dynShadowsMs) * 0.2 : ms }
      if (tsVolCloudsRan && vc1 > vc0) { const ms = Number(vc1 - vc0) / 1e6; volCloudsMs = volCloudsMs ? volCloudsMs + (ms - volCloudsMs) * 0.2 : ms }
      if (tsFroxelFogRan && ff1 > ff0) { const ms = Number(ff1 - ff0) / 1e6; froxelFogMs = froxelFogMs ? froxelFogMs + (ms - froxelFogMs) * 0.2 : ms }
    } else if (tsSampledPhase === 1) {
      if (tsGiRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giMs = sceneRenderer.giMs ? sceneRenderer.giMs + (ms - sceneRenderer.giMs) * 0.2 : ms }
    } else if (tsSampledPhase === 2) {
      if (tsGiRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giCascadeMs = sceneRenderer.giCascadeMs ? sceneRenderer.giCascadeMs + (ms - sceneRenderer.giCascadeMs) * 0.2 : ms }
    } else if (tsSampledPhase === 3) {
      if (tsGiRan) {
        if (g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giTraceMs = sceneRenderer.giTraceMs ? sceneRenderer.giTraceMs + (ms - sceneRenderer.giTraceMs) * 0.2 : ms }
        if (t1 > t0) { const ms = Number(t1 - t0) / 1e6; sceneRenderer.giSvgfMs = sceneRenderer.giSvgfMs ? sceneRenderer.giSvgfMs + (ms - sceneRenderer.giSvgfMs) * 0.2 : ms }
      }
    }
    const through = tsWindowed && d > c ? Number(d - c) / 1e6 : 0
    windowMs += (through - windowMs) * 0.1
    // (The last one as it was is kept beside the smoothed: late frames are answered by what the march took just now.)
    // Both marches as one stretch of the GPU's time, from where the page's own began to where the window's ended: added
    // up, the two overlapped and were counted for more than they took.
    if (b > a) {
      marchMs = tsWindowed && d > a ? Number(d - a) / 1e6 : Number(b - a) / 1e6
      gpuMs += (marchMs - gpuMs) * 0.1
      // The governor's GPU sample: the march's own span (it grows with the pixels) and the timed output-size passes.
      // (Where every pass is stamped the governor's sample is the whole frame's, given as each of those is read: gpu-frame-cost.ts.)
      marchPerScale2 = marchMs / Math.max(0.01, tsSampledScale * tsSampledScale)
      if (clocked && !frameCost?.on) { const fixedMs = fixedGpuMs(); pacing.governor.sample(tsSampledScale, marchMs, fixedMs); pacing.feed.sample(tsSampledScale, marchMs, fixedMs) }
    }
  }
  const tsReadbackOptsScratch = clock
    ? {
        buffer: clock.read,
        device,
        isLost,
        faults: gpu.faults,
        into: clockWordsScratch,
        onDone: onClockDone,
        onWords: onClockWords,
      }
    : null

  const onPodiumPictured = () => podiumHost?.pictured()
  const onPodiumFailed = (e: unknown) => podiumHost?.failed(e)
  const onDissolveShown = () => farModel.shown()

  let loopDestroyed = false
  let removeVisibilityListeners: (() => void) | null = null
  if (typeof document !== 'undefined') {
    const resume = () => {
      if (loopDestroyed || document.hidden || isLost()) return
      const now = performance.now()
      frameClock.resumed = true
      frameClock.last = now
      frameRan = now
      world.resetWatchdog(now)
      if (getTicking() && getTickSentAt() > 0) setTickSentAt(now)
      // WebKit/iOS can invalidate the WebGPU canvas swapchain while backgrounded even when the device survives.
      try { context.configure({ device, format: gpu.format, alphaMode: getPortalAlpha() ? 'premultiplied' : 'opaque' }) } catch { /* handled on draw or device.lost */ }
    }
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    document.addEventListener('visibilitychange', resume)
    globalThis.addEventListener?.('pageshow', onPageShow)
    removeVisibilityListeners = () => {
      document.removeEventListener('visibilitychange', resume)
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
    if (frameRan > 0) lastRawCpuMs = Math.max(0, performance.now() - frameRan)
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
      hsm.setEngaged(!first || first.engaged)
      hsm.setPauseReason('settings-apply', isPendingSettingsApply())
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
      const v = view(), to = fit()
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
        if (!menuPaused) ph?.fallOn(dt)
        lap('fallOn')
        if (!indoors) {
          const warmFrames = getResetWarmFrames()
          if (warmFrames > 0) {
            // Stagger post-reset world cut, street repopulation, and neighborhood hydration across frames (#255).
            if (warmFrames <= 2) streetLife?.frame(dt * worldRate, v)
            if (warmFrames <= 1) neighborhood?.frame(v)
            decResetWarmFrames()
          } else {
            streetLife?.frame(dt * worldRate, v)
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
      } else {
        lap('fallOn')
        lap('street')
      }
      const worldEye = eyeFine(interiorSys?.streetAnchor ?? getAhead() ?? v.eye)
      if (bayOn && !podiumActive && !indoors && !resetInProgress && (ph?.alive.wheelDrive || world.raceLine || eyeSpeed >= 10)) {
        if (now >= predictionAt) {
          const yaw = Math.atan2(v.forward[0], -v.forward[2]), turn = yaw - lastYaw
          const wheel = ph?.alive.wheelDrive
          const hint = predictor.predict(mapSys?.data ?? null, {
            x: v.eye[0] / M, z: v.eye[2] / M, vx: engineFrame.eyeVelocity[0] / M, vz: engineFrame.eyeVelocity[1] / M,
            lookX: v.forward[0], lookZ: v.forward[2], roadblocks, line: world.raceLine,
            yawRate: predictionAt ? Math.atan2(Math.sin(turn), Math.cos(turn)) * 1000 / (now - predictionAt + 60) : 0,
            steer: wheel?.steer ?? 0, brake: wheel?.brake ?? 0, handbrake: !!wheel?.handbrake,
          })
          lastYaw = yaw; predictionAt = now + 60
          world.setStreamHint(hint)
          farModel.setStreamHint?.(hint)
          if (!warming && now >= warmAt) {
            warming = true; warmAt = now + 300
            void warm(v.eye[0], v.eye[2], 1100, undefined, hint).catch(() => {}).finally(() => { warming = false })
          }
        }
      } else if (world.streamHint) {
        world.setStreamHint(null)
        farModel.setStreamHint?.(null)
        predictionAt = 0
        clearCorridor()
      }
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
      if (seen.near > 0) world.takeBudgetMs = loaderUp ? (pacing.tier === 'phone' ? 8 : Infinity) : worldTakeBudgetMs(eyeSpeed, world.stats.wanted)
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
          recordLastFramePerf(performance.now() - began, false)
          return false
        }
        lastCoveredDraw = now
      } else if (cover && !cover.classList.contains('done') && !cover.classList.contains('failed')) {
        // The same ~4 Hz after the near picture while the loader still covers the canvas (until `done` starts showing it):
        // full-rate draws nobody sees only slow the boxes, uploads and shader compiles it is waiting for.
        if (now - lastCoveredDraw < 250) {
          recordLastFramePerf(performance.now() - began, false)
          return false
        }
        lastCoveredDraw = now
      }
      const sceneRenderer = getSceneRenderer()
      if (giEditPending && world.stats.stale === 0) {
        giEditPending = false
        sceneRenderer.bumpGiForceFull()
        sceneRenderer.giSvgfReset = true
      }
      if (spoiled.length && !off.has('spoil') && world.stats.stale === 0 && world.stats.wanted === 0) {
        for (const edit of spoiled) march.sun.spoil(edit)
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
      const cameraCut = eyeJumpM > smoothJumpLimitM || fwdDot < 0.7 || fovJump > 0.15 || stateChanged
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
        taaMs = 0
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
      const texMs = performance.now() - texBegan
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
      const uiWorkMs = performance.now() - uiBegan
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
      if (timed && clock && tsReadbackOptsScratch) {
        clock.busy = true
        tsSampledPhase = timedPhase
        // The scale this frame was drawn at: the governor reads its march time per pixel, not as now.
        tsSampledScale = getScale()
        tsPaceFrame = paceFrame
        tsSunDrew = sunDrew
        tsWindowed = sceneOut.windowed
        tsGtaoRan = sceneOut.gtaoRan
        tsTaaRan = taaRan
        tsClusterRan = sceneOut.clusterRan
        tsDynShadowRan = sceneOut.dynShadowRan
        tsVolCloudsRan = sceneOut.volCloudsRan
        tsFroxelFogRan = froxelFogRan
        tsGiRan = sceneOut.giRan
        // The pace phase comes between two of the clock's own (probe on only); they keep their order.
        if (timedPace) clock.paceTurn = false
        else { clock.phase = sceneOut.giRan ? ((clock.phase + 1) & 3) : 0; clock.paceTurn = paceOn() }
        void readMappedTimestampBuffer(tsReadbackOptsScratch)
      }
      if (++frames % 15 === 0) {
        const s = world.stats
        over.status(`${saying ? `${saying} · ` : ''}${(1000 / frameMs).toFixed(0)} fps · march ${gpuMs.toFixed(1)} ms at ${to.size[0]} x ${to.size[1]} · ${s.wanted ? `making ${s.wanted} sectors` : 'world made'} · ${(s.poolUsed / 262144).toFixed(0)} of ${(s.poolWords / 262144).toFixed(0)} MB${s.full ? ` · ${s.full} did not fit` : ''} · ${pose.x.toFixed(0)}, ${pose.y.toFixed(0)}, ${pose.z.toFixed(0)} m · ${getSpeed().toFixed(0)} m/s`)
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
      const frameCpuMs = performance.now() - began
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
        settlerSample.totalGpuMs = g.whole ? g.fixedMs + g.costPerScale2 * g.scale * g.scale : gpuMs + fixedGpuMs()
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

  const r3NonNeg = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 0)
  const computeTotalGpuMs = (): number => {
    if (!gpu.canTime) return 0
    if (frameCost?.on && frameCost.hasReading) return r3NonNeg(Math.max(frameCost.smoothSumMs, gpuMs))
    if (!clock) return 0
    const marchVal = r3NonNeg(gpuMs)
    const taaVal = r3NonNeg(taaMs)
    const froxelVal = r3NonNeg(froxelFogMs)
    const cloudsVal = r3NonNeg(volCloudsMs)
    const dynShVal = r3NonNeg(dynShadowsMs)
    const clusterVal = r3NonNeg(clusterLightsMs)
    const portalVal = r3NonNeg(windowMs)
    return r3NonNeg(Math.max(marchVal, marchVal + taaVal + froxelVal + cloudsVal + dynShVal + clusterVal + portalVal))
  }
  const snapshotGpuPassMs = (): GpuPassBreakdown => {
    if (!gpu.canTime) return createGpuPassBreakdown(false, 'none')
    if (frameCost?.on && frameCost.hasReading) {
      const out = frameCost.passBreakdown()
      const marchFloor = r3NonNeg(gpuMs)
      if (out.totalGpuMs < marchFloor) out.totalGpuMs = marchFloor
      return out
    }
    const out = createGpuPassBreakdown(true, clock ? 'clock' : 'none')
    if (!clock) return out
    const sceneGi = getSceneRenderer()?.giMs ?? 0
    const gtaoVal = r3NonNeg(gtaoMs)
    const giVal = r3NonNeg(sceneGi)
    const taaVal = r3NonNeg(taaMs)
    const froxelVal = r3NonNeg(froxelFogMs)
    const cloudsVal = r3NonNeg(volCloudsMs)
    const dynShVal = r3NonNeg(dynShadowsMs)
    const clusterVal = r3NonNeg(clusterLightsMs)
    const portalVal = r3NonNeg(windowMs)
    const marchVal = r3NonNeg(gpuMs)
    out.marchMs = marchVal
    out.marchShade = r3NonNeg(Math.max(0, gpuMs - gtaoVal - giVal))
    out.gtao = gtaoVal
    out.gi = giVal
    out.taa = taaVal
    out.froxelFog = froxelVal
    out.volClouds = cloudsVal
    out.dynShadows = dynShVal
    out.clusterLights = clusterVal
    out.overlays = portalVal
    out.totalGpuMs = r3NonNeg(Math.max(marchVal, marchVal + taaVal + froxelVal + cloudsVal + dynShVal + clusterVal + portalVal))
    return out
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
    get gpuMs() { return gpuMs },
    get totalGpuMs() { return computeTotalGpuMs() },
    get gpuPassMs() { return snapshotGpuPassMs() },
    get marchMs() { return marchMs },
    get windowMs() { return windowMs },
    get cpuMs() { return cpuMs },
    get lastRawCpuMs() { return lastRawCpuMs },
    get workCpuMs() { return workCpuMs },
    get presentWaitMs() { return presentWaitMs },
    get taaMs() { return taaMs },
    get gtaoMs() { return gtaoMs },
    get clusterLightsMs() { return clusterLightsMs },
    get dynShadowsMs() { return dynShadowsMs },
    get volCloudsMs() { return volCloudsMs },
    get froxelFogMs() { return froxelFogMs },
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
