// What the frame loop is given and what it hands back (frame-loop.ts builds it).
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { Report } from '../../../../../engine/probe/tell.ts'
import type { AutoDetectController } from '../../../../../engine/page/auto-detect-runtime.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { PacingFeature } from '../../../../../engine/page/features/pacing.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { GlowPass, GlowSource } from '../../../../../engine/page/glow.ts'
import type { HwUiMount } from '../../../../../engine/page/hw-ui/mount.ts'
import type { FrameCost, GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import type { GraphicsSetupChoice } from '../../../../../engine/page/graphics-setup.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { InteriorSystem } from '../../../../../engine/page/interiors.ts'
import type { Marcher, View } from '../../../../../engine/page/march.ts'
import type { MapSystem } from '../../../../../engine/page/minimap.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { QualitySpec, QualityTier } from '../../../../../engine/page/perf-mode.ts'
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
import type { FrameClock } from '../../../../../engine/page/steer.ts'
import type { StreetMeshCar } from '../../../../../engine/page/street-mesh.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { AppHsm } from '../../../../../engine/runtime/app-hsm.ts'
import type { SimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { RealmLook, ShownLight } from '../../../../../engine/page/main/atmosphere.ts'
import type { CameraShot } from './camera.ts'
import type { OverlayRenderer } from './frame-overlays.ts'
import type { SceneRenderer } from './frame-scene.ts'
import type { SunRoomStats } from './local-ui.ts'
import type { Core, PlayHooks } from '../../../../../engine/page/main/types.ts'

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
  /** Fits screen targets or returns null for ~1 frame while draining the GPU queue on phone orientation flips (#1733). */
  readonly fitOrDrain?: (allowDrain: boolean) => Offscreen | null
  /** Releases offscreen & downstream screen-sized GPU targets when backgrounded on phone (#1733). */
  readonly releaseScreenTargets?: () => void
  /** True on phone-tier devices (gates aggressive background GPU target trim and orientation queue drain, #1733). */
  readonly phone?: boolean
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
  readonly getFeedback?: () => { readonly isOpen: boolean; readonly isCapturing: boolean } | null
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
  sunMost(budget: number, moving: boolean, fastShade?: boolean): number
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
