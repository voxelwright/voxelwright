// Critical Frame-1 GPU pipeline creation, lazy secondary pass loaders, staggered warmup, and deferred sound (#83, #708, #840).
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import { behind } from './behind-loader.ts'
import { BUDGET, CATENARY_WIRES_ON, FURNITURE_ON, ON as BAY_ON, place, type Source } from '../../../../../engine/page/bay.ts'
import { furniture, furnitureView, openFurniture, setFurnitureView, sparksView } from '../../../../../engine/page/street-furniture.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { AmbientAir } from '../../../../../engine/page/ambient-air.ts'
import type { DrivingVfxPass } from '../../../../../engine/page/driving-vfx.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { RacingRibbonPass } from '../../../../../engine/page/racing/racing-line.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import type { EggSky } from '../../../../../engine/page/eggs-sky.ts'
import type { EnvProbeSize } from '../../../../../engine/page/env-probe.ts'
import { far as farOf, type Far } from '../../../../../engine/page/far.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import { glow, postFx, type GlowPass } from '../../../../../engine/page/glow.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { BrickSurfacePass } from '../../../../../engine/page/brick-surface.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import { GROUND_TRAIL_HIGH_DIM, GROUND_TRAIL_LOW_DIM } from '../../../../../engine/page/ground-trails.ts'
import type { HeroRenderer } from '../../../../../engine/page/hero-mesh.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { unseen } from '../../../../../engine/page/landing-view.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { PlaceManifest } from '../../../../../engine/runtime/place-manifest.ts'
import { readPlaceAtmosphereExt } from '../../../../../engine/runtime/place-loader.ts'
import { marcher, MIRRORS, SHADOWS, type Marcher } from '../../../../../engine/page/march.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { qualitySpecFor, QUALITY_SPECS, type BudgetTier, type QualityFeatures, type QualitySpec, type QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import type { PodiumReflection } from '../../../../../engine/page/podium-refl.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { RadioMediaSource } from '../../../../../engine/page/pwa.ts'
import { createQuickRadioTuner, type QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RadioPicker } from '../../../../../engine/page/radio-ui.ts'
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { EngineSound } from '../../../../../engine/page/realm-ui.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import { save } from '../../../../../engine/page/save.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { ProviderId, RadioState } from '../../../../../engine/page/sound/radio.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from '../../../../../engine/page/sound/audio-prefs.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Space } from '../../../../../engine/page/space.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { Under } from '../../../../../engine/page/under.ts'
import type { VolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import { wasmView } from '../../../../../engine/page/wasm.ts'
import type { Flowing, ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { GpuSmokeGrid } from '../../../../../engine/page/smoke-grid.ts'
import type { GpuSdfSculpt } from '../../../../../engine/page/sdf-sculpt.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import { SIDE, type World } from '../../../../../engine/page/world.ts'
import { M, type Core, type PlayHooks } from '../../../../../engine/page/main/types.ts'
import { fetchStored } from '../../../../../engine/page/stored.ts'
import { carsPackFetch } from '../../../../../engine/page/pack.ts'
import type { ShaderWarmupProvider } from './boot-gate.ts'
import {
  enqueueIdlePrewarm,
  getPipelineRegistrySnapshot,
  markLoaderDismissed,
  runHiddenWarmupFrames,
  setPipelineRegistryMode,
  startOverlappedPrewarm,
  tierAllows,
  type HiddenWarmupEffect,
  type HiddenWarmupResult,
  type PrewarmBatchResult,
  type PrewarmTask,
} from '../../../../../engine/page/pipeline-registry.ts'

declare global { var VW_LANDING: boolean | undefined }

export interface PipelinesDeps {
  readonly gpu: Gpu
  readonly world: World
  readonly core: Pick<
    Core,
    'memory' | 'ground_at' | 'top_at' | 'paving_at' | 'world_road_step' | 'feet_at' | 'edits_room' | 'world_edit' | 'world_kind' | 'world_solid' | 'world_solid_box' | 'world_axis_hit'
  >
  readonly controls: Input
  readonly over: Hud
  readonly query: URLSearchParams
  readonly canvas: HTMLCanvasElement
  readonly pwa: { bindRadio(radio: RadioMediaSource): void }
  readonly phone: boolean
  readonly stageWorkbench: boolean
  readonly podiumHost: PodiumHost | undefined
  readonly hasCompute: boolean
  readonly budgetTier: BudgetTier
  readonly renderMax: readonly [number, number]
  readonly initMax: readonly [number, number]
  readonly halfInitMax: readonly [number, number]
  readonly envProbeSize: EnvProbeSize
  readonly bootSpec: QualitySpec
  readonly bootFastShade: boolean
  readonly bootAutotile: boolean
  readonly gtaoAlloc: boolean
  readonly giAlloc: boolean
  readonly sparseVisAlloc: boolean
  readonly splitReflAlloc: boolean
  readonly restirAlloc: boolean
  readonly taaAsked: boolean
  readonly dynShadowsAsked: boolean
  readonly skyLutAsked: boolean
  readonly volCloudsAsked: boolean
  readonly froxelFogAsked: boolean
  readonly initialUpscaleMode: UpscaleMode
  readonly initialTaaEnabled: boolean
  readonly initialClusterLightsEnabled: boolean
  readonly initialDynShadowsEnabled: boolean
  readonly initialSkyLutEnabled: boolean
  readonly initialVolCloudsEnabled: boolean
  readonly initialFroxelFogEnabled: boolean
  readonly initialGiOverride: boolean | null
  readonly initialRestirOverride: boolean | null
  readonly eagerAll: boolean
  readonly eagerTaa: boolean
  readonly eagerDynShadows: boolean
  readonly eagerSkyLut: boolean
  readonly eagerVolClouds: boolean
  readonly eagerFroxelFog: boolean
  readonly eagerGi: boolean
  readonly eagerRestir: boolean
  readonly eagerCluster: boolean
  readonly eagerGtao: boolean
  readonly eagerFog: boolean
  readonly eagerSpace: boolean
  readonly eagerNight: boolean
  readonly giParam: string | null
  readonly restirParam: string | null
  readonly farAsked: string | null
  readonly releasedPromise: Promise<Source | null>
  readonly earlyEye: readonly [number, number, number]
  readonly earlyYaw: number
  readonly earlyPitch: number
  readonly earlyFov: number
  readonly applyOpeningFrustum: (eye: readonly [number, number, number], yaw: number, pitch: number, fovDeg: number) => void
  readonly getPodiumActive: () => boolean
  readonly getActiveTier: () => QualityTier
  readonly getActiveFeatures: () => QualityFeatures
  readonly getScale: () => number
  readonly getLost: () => boolean
  readonly getHour: () => number | null
  readonly getFlames: () => Float32Array
  readonly getBodies: () => number
  readonly getPlayHooks: () => PlayHooks | null
  readonly getStreetLife?: () => Pick<Street, 'people'> | null
  readonly getPillars: () => PillarsLoop | null
  readonly getFirst: () => First | null
  readonly getSyncRadioTriggers: () => ((st: RadioState) => void) | null
  readonly setSilenceAudio?: (fn: () => void) => void
  readonly getUpscaleMode?: () => UpscaleMode
  readonly onUpscaleReady?: (mode: UpscaleMode, enabled: boolean) => void
  readonly onTaaFailed?: () => void
  readonly onResetGi?: () => void
  readonly onResetRestir?: () => void
  readonly onResetVolumetrics?: () => void
  readonly onResetTaa?: () => void
  readonly onFroxelFogReset?: () => void
  readonly onVolCloudsReset?: () => void
  /** Skip initializing audio / radio controls (used during in-place GPU device recovery). */
  readonly skipSound?: boolean
  /** True when rebuilding pipelines in-place after `device.lost` (paces overlapped prewarm to avoid stalls). */
  readonly recover?: boolean
  /** Existing quick-radio tuner preserved across in-place GPU recovery (#1495). */
  readonly existingQuickTuner?: QuickRadioTuner | null
  /** Live marcher getter so preserved hearing (`ears`) reads post-recovery weather/underwater state (#1495). */
  readonly getLiveMarch?: () => Marcher
  /** Live water getter so preserved hearing (`ears`) reads post-recovery waterfall landings (#1495). */
  readonly getLiveWater?: () => Flowing | null
  /** Persistent audio owner carried across GPU device recovery so pending `sound()` never strands or duplicates (#1495). */
  readonly sharedAudio?: SharedAudioOwner
  /** Optional validated `PlaceManifest` driving coastal bay horizon & marine piers (#1506). */
  readonly place?: PlaceManifest | null
}

export interface SharedAudioOwner {
  ears: ReturnType<typeof rawHearingFn> | null
  soundVoice: Sound | null
  soundPromise: Promise<ReturnType<typeof rawHearingFn> | null> | null
  silenceAudioFn: (() => void) | null
}

export interface ShaderWarmupStatus {
  readonly ready: boolean
  readonly skipped: boolean
  readonly phase: 'boot' | 'loader' | 'background' | 'ready'
  readonly compiled: number
  readonly total: number
  readonly durationMs: number
  /** Forwarded from `gpu.pipelines` when present (Lane 1). */
  readonly syncAfterReady: number
  readonly peakInFlightPostBoot: number
  /** Late pipeline compiles recorded after `loaderDismissed` outside `'studio'` / `'idle'` (#1610, #1611). */
  readonly latePipelineCompiles: number
  /** Hidden offscreen warmup frames completed before loader dismiss (#1610). */
  readonly warmupFrames: number
  /** First-5-minute effect groups covered by hidden warmup frames (#1610). */
  readonly warmupCoveredEffects: readonly HiddenWarmupEffect[]
}

interface GpuPipelinesTelemetry {
  declareWarmSet?(total: number): void
  markWarmStep?(count?: number): void
  markReady?(ready?: boolean): void
  setPostBootQueue?(on: boolean): void
  readonly syncAfterReady?: number
  readonly peakInFlightPostBoot?: number
  readonly latePipelineCompiles?: number
}

export interface PipelinesController {
  readonly march: Marcher
  readonly blit: GlowPass
  readonly farModel: Far
  readonly released: Source | null
  readonly nearLevels: World['levels']

  taaPass: TaaPass | null
  dynShadows: DynamicShadows | null
  skyLut: SkyLut | null
  volClouds: VolumetricClouds | null
  froxelFog: FroxelFogPass | null
  giPass: VoxelGIPass | null
  restirPass: RestirDIPass | null
  catenaryWires: CatenaryWires | null
  groundTrails: GroundTrails | null
  brickSurface: BrickSurfacePass | null
  windField: WindFieldPass | null
  clothBanners: ClothBanners | null
  ambientAir: AmbientAir | null
  drivingVfx: DrivingVfxPass | null
  racingRibbon: RacingRibbonPass | null
  roosterParticles: GpuParticles | null
  shallowWaterWakes: ShallowWaterWakes | null
  debrisParticles: GpuParticles | null
  gpuSmokeGrid: GpuSmokeGrid | null
  gpuSdfSculpt: GpuSdfSculpt | null
  planet: Space | null
  skyEggs: EggSky | null
  heroRenderer: HeroRenderer | undefined
  podiumRefl: PodiumReflection | null
  heroMeshMod: typeof import('../../../../../engine/page/hero-mesh.ts') | null
  heroVehicleMod: typeof import('../../../../../engine/page/hero-vehicle.ts') | null
  debris: Crumbs | null
  smoke: Puffs | null
  water: Flowing | null
  shade: Under | null
  roadTracks: Tracks | null
  falling: Pieces | null
  marine: Fog | null
  folk: People | null
  staff: Wand | null
  carWheels: Wheels | null
  ragdolls: RagdollLiveController | null
  ears: ReturnType<typeof rawHearingFn> | null
  soundVoice: Sound | null

  heroSurfaceMaskOn: boolean
  catenaryEnabled: boolean
  catenaryShadowsEnabled: boolean
  upscaleMode: UpscaleMode
  pendingUpscaleMode: UpscaleMode
  taaEnabled: boolean
  dynShadowsEnabled: boolean
  dynShadowsSize: number
  skyLutEnabled: boolean
  volCloudsEnabled: boolean
  volCloudsMax: [number, number]
  froxelFogEnabled: boolean
  clusterLightsEnabled: boolean
  giOverride: boolean | null
  restirOverride: boolean | null
  taaNeedsReset: boolean
  prevOverlayValid: boolean
  giNeedsReset: boolean
  giForceFullFrames: number
  restirNeedsReset: boolean
  volCloudsNeedsReset: boolean
  froxelFogNeedsReset: boolean
  readonly taaGlowSrc: {
    texture: GPUTexture
    color: GPUTextureView
    size: [number, number]
    allocSize: [number, number]
    bloomSize: [number, number]
    bloomAllocSize: [number, number]
  }

  firstDrawn: boolean
  nearPainted: boolean
  dissolved: boolean
  readonly firstPicture: Promise<void>
  readonly nearPicture: Promise<void>
  readonly loaderDone: Promise<void>
  readonly afterLoaderGone: Promise<void>
  readonly afterNearPaint: Promise<void>
  readonly afterDissolve: Promise<void>
  /**
   * The arrival (#711) keeps the loader up until the game is playable (owner, 2026-12-09: the loader ended long before
   * the game had loaded, and the player was down 10-20 s before keys answered). This starts what waits for the
   * loader's dissolve (`afterDissolve`) now, behind it, so that it is all loaded before the map is shown.
   */
  releaseBehindLoader(): void
  /** Whether `releaseBehindLoader` was called: the loader is held for the arrival, and only the arrival lets it go. */
  readonly heldForArrival: boolean
  readonly shaders: ShaderWarmupStatus
  firstPictured(): void
  nearPictured(): void
  finishLoading(): void
  /** Marks pipelines ready once hidden warmup frames complete (#1611). */
  markShadersReadyFinal(): void
  /** Modular hook for external shader warmup providers (`#1610` / `#1611`). */
  registerWarmupProvider(provider: ShaderWarmupProvider): () => void
  warmActiveShadersBehindLoader(opts?: { readonly maxMs?: number; readonly deferMarkReady?: boolean; readonly includeFirst5m?: boolean }): Promise<void>
  runHiddenWarmup(): Promise<HiddenWarmupResult>
  markTier2OverlaysExpected(): void
  setTier2OverlaysWarm(p: Promise<unknown>): void
  markShadersReady(deferMarkReady?: boolean): void
  startSecondaryWarmup(): void

  ensureFurniture(): Promise<void>
  ensurePlanet(): void
  ensureSkyEggs(): void
  ensureCatenaryWires(): void
  ensureGroundTrails(): void
  ensureBrickSurface(): void
  ensureWindField(): void
  ensureClothBanners(): void
  ensureAmbientAir(): void
  ensureDrivingVfx(): void
  ensureRacingRibbon(): void
  ensureRoosterParticles(): void
  ensureShallowWaterWakes(): void
  ensureDebrisParticles(): void
  ensureGpuSmokeGrid(): void
  ensureGpuSdfSculpt(): void
  ensureSkyLut(): void
  ensureClusterLights(): void
  ensureTaa(want: UpscaleMode): void
  ensureDynShadows(size?: number): void
  ensureGiPass(): void
  ensureFroxelFog(dims?: readonly [number, number, number]): void
  ensureVolClouds(): void
  ensureVolCloudsSize(needW: number, needH: number): void
  ensureRestirPass(): void
  loadHeroRenderer(mode?: 'warm'): Promise<HeroRenderer>
  ensurePodiumRefl(): void
  applyHeroSurfaceMask(on: boolean): boolean
  bindSmokeSolidSampler(s: Puffs): void
  resetGi(): void
  resetRestir(): void
  resetVolumetrics(): void
  resetTaa(): void
  pendingOpenings(): Promise<void>[]

  readonly soundEnabled: boolean
  readonly taaFailed: boolean
  readonly loaderDismissed: boolean
  readonly ENGINE_SOUNDS: readonly EngineSound[]
  engineSound: EngineSound
  setEngineSound(mode: EngineSound): void
  readonly audio: {
    get(): AudioPrefs
    set(patch: AudioPrefsPatch): AudioPrefs
    subscribe(fn: (prefs: AudioPrefs) => void): () => void
  }
  startSound(): Promise<ReturnType<typeof rawHearingFn> | null>
  openRadioPicker(tab?: ProviderId): void
  readonly quickTuner: QuickRadioTuner | null
  setRadioDriving(on: boolean): void
  silenceAudio(): void
  /** Releases all GPU resources owned by this pipeline set (leaves audio intact for in-place `device.lost` recovery). */
  destroy(): void
}

export interface PacedWarmupOptions {
  readonly delayMs: number
  readonly startIndex?: number
  readonly isStopped?: () => boolean
  readonly yieldFrame?: () => Promise<void>
  readonly waitMs?: (ms: number) => Promise<void>
  readonly onStep?: (index: number, total: number) => void
}

/** Minimum inter-slice delay (ms) between secondary pipeline warmup slices: >= 50 ms on phone/WebKit, >= 32 ms elsewhere. */
export function secondarySliceDelayMs(phone: boolean, ua = typeof navigator !== 'undefined' ? navigator.userAgent ?? '' : ''): number {
  const isWebKit = phone || (/AppleWebKit/i.test(ua) && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(ua))
  return isWebKit ? 50 : 32
}

/**
 * Runs secondary warmup slices sequentially, awaiting each slice's async pipeline creation and
 * yielding at least one rAF + `delayMs` between slices so Metal presentation is never starved.
 */
export async function runPacedSlices(
  slices: readonly (() => unknown)[],
  opts: PacedWarmupOptions,
): Promise<void> {
  const yieldFrame = opts.yieldFrame ?? (() => (
    typeof requestAnimationFrame === 'function'
      ? new Promise<void>((r) => requestAnimationFrame(() => r()))
      : Promise.resolve()
  ))
  const waitMs = opts.waitMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const start = Math.max(0, opts.startIndex ?? 0)
  for (let i = start; i < slices.length; i++) {
    if (opts.isStopped?.()) return
    try {
      await slices[i]()
    } catch (e) {
      console.warn('secondary warmup slice failed:', e)
    }
    opts.onStep?.(i, slices.length)
    if (i + 1 < slices.length && !opts.isStopped?.()) {
      await yieldFrame()
      if (opts.delayMs > 0) await waitMs(opts.delayMs)
    }
  }
}

/**
 * Builds critical Frame-1 WebGPU pipelines, attaches lazy secondary pass loaders,
 * schedules staggered shader warmup after first paint, and defers AudioContext setup.
 */
export async function openPipelines(deps: PipelinesDeps): Promise<PipelinesController> {
  const {
    gpu, world, core, controls, over, query, canvas, pwa, phone, stageWorkbench, podiumHost,
    hasCompute, budgetTier, renderMax, initMax, halfInitMax, envProbeSize, bootSpec,
    bootFastShade, bootAutotile, gtaoAlloc, giAlloc, sparseVisAlloc, splitReflAlloc, restirAlloc,
    taaAsked, dynShadowsAsked, skyLutAsked, volCloudsAsked, froxelFogAsked,
    eagerAll, eagerTaa, eagerDynShadows, eagerSkyLut, eagerVolClouds, eagerFroxelFog,
    eagerGi, eagerRestir, eagerCluster, eagerGtao, eagerFog, eagerSpace, eagerNight,
    giParam, restirParam, farAsked, releasedPromise, earlyEye, earlyYaw, earlyPitch, earlyFov,
    applyOpeningFrustum, getPodiumActive,
  } = deps
  const { device } = gpu

  const deferPass = { defer: !eagerAll }
  const groundTrailsWanted = query.get('trails') !== '0' && hasCompute && (!phone || query.get('trails') === '1')
  const brickSurfaceWanted = query.get('bricksurf') !== '0' && hasCompute && (!phone || query.get('bricksurf') === '1')
  const windFieldWanted = query.get('wind') !== '0' && hasCompute && (!phone || query.get('wind') === '1')
  const clothBannersWanted = query.get('wind') !== '0' && query.get('banners') !== '0' && hasCompute && (!phone || query.get('banners') === '1')
  const ambientAirWanted = !stageWorkbench && query.get('ambient_air') !== '0' && (!phone || query.get('ambient_air') === '1')
  const upperWindowWanted = query.get('upperparallax') !== '0'
  let marchRef: Marcher | null = null
  const marchPromise = marcher(device, gpu.sceneFormat, world, false, !!LOCAL?.release, renderMax, {
    envProbeSize,
    fastShade: bootFastShade,
    autotile: bootAutotile,
    gtao: gtaoAlloc,
    gi: giAlloc,
    sparseVis: sparseVisAlloc,
    splitRefl: splitReflAlloc,
    taaMeta: bootSpec.taaMeta && !bootFastShade,
    deferNonCritical: !eagerAll,
    podium: getPodiumActive(),
    eagerGtao,
    eagerGi,
    eagerRestir,
    eagerNight,
    phone,
    brickSurface: brickSurfaceWanted && (query.get('bricksurf') === '1' || bootSpec.brickSurface !== 'off'),
    groundTrails: groundTrailsWanted && (query.get('trails') === '1' || bootSpec.groundTrails !== 'off'),
    foliageShade: windFieldWanted && (query.get('wind') === '1' || bootSpec.windField),
    foliageWarp: windFieldWanted && (query.get('wind') === '1' || bootSpec.windField),
    upperWindow: upperWindowWanted && (query.get('upperparallax') === '1' || bootSpec.upperWindow),
    layeredAsphalt: !phone && bootSpec.roadSurface !== 'basic',
    detailedRain: !phone && bootSpec.roadSurface === 'full',
  }).then((m) => {
    marchRef = m
    loading.step('engine')
    return m
  })
  const atmosphereExt = readPlaceAtmosphereExt(deps.place)
  const bayHorizon = deps.place ? atmosphereExt.bayHorizon : false
  const farPromise = releasedPromise.then((rel) =>
    farOf(
      device,
      gpu.sceneFormat,
      () => marchRef!,
      farAsked ?? (rel?.far ? rel.manifest : LOCAL?.far ? new URL(LOCAL.far, location.href).href : null),
      farAsked === null && rel?.far ? rel.farListing : undefined,
      { bayHorizon },
    ),
  )

  const dynShadowOpts = phone ? { maxBoxCasters: 512, maxMeshDraws: 256 } : undefined
  const giOptions = (maxSize: readonly [number, number]) =>
    phone
      ? { maxSize, cascadeSize: [32, 16, 32] as const, cascadeVoxelCells: [16, 64, 256] as const, maxActiveCells: 4096, atrousPasses: 2, skipPrivateScratch: true }
      : { maxSize, skipPrivateScratch: true }
  const restirOptions = (maxSize: readonly [number, number], m: Pick<Marcher, 'restirOcclusionWgsl' | 'worldBindGroupLayout'>) => ({
    maxSize,
    evalMode: 'scene' as const,
    occlusionWgsl: m.restirOcclusionWgsl,
    occlusionBindGroupLayout: m.worldBindGroupLayout,
    skipPrivateScratch: true,
    ...(phone ? { initialCandidates: 8, maxTemporalM: 12, spatialNeighbors: 2, spatialRadius: 12 } : {}),
  })

  let clusterLightsEnabled = deps.initialClusterLightsEnabled
  const [
    march,
    blit,
    farModel,
    initTaa,
    initDynShadows,
    initSkyLut,
    initVolClouds,
    initFroxelFog,
    initGi,
    initPlanet,
    initCatenaryWires,
    initAmbientAir,
    initRestir,
    initDebris,
    initSmoke,
    initWater,
    initShade,
    initRoadTracks,
    released,
  ] = await Promise.all([
    marchPromise,
    glow(gpu),
    farPromise,
    eagerTaa && taaAsked && hasCompute
      ? import('../../../../../engine/page/taa.ts').then(({ createTaa }) =>
          createTaa(device, initMax, {
            depthHistory: bootSpec.taaMeta && !bootFastShade,
            prepared: BUDGET.taaPrepared && query.get('tsr') !== 'legacy',
          }))
      : Promise.resolve<TaaPass | null>(null),
    eagerDynShadows && dynShadowsAsked
      ? import('../../../../../engine/page/dynamic-shadows.ts')
          .then(({ createDynamicShadows }) => createDynamicShadows(device, bootSpec.dynShadowSize, dynShadowOpts))
          .catch((e) => { console.warn('dynShadows init failed:', e); return null })
      : Promise.resolve<DynamicShadows | null>(null),
    eagerSkyLut && skyLutAsked && hasCompute
      ? import('../../../../../engine/page/sky-lut.ts')
          .then(({ createSkyLut }) => createSkyLut(device))
          .catch((e) => { console.warn('skyLut init failed:', e); return null })
      : Promise.resolve<SkyLut | null>(null),
    eagerVolClouds && volCloudsAsked && hasCompute
      ? import('../../../../../engine/page/volumetric-clouds.ts')
          .then(({ createVolumetricClouds }) => createVolumetricClouds(device, renderMax))
          .catch((e) => { console.warn('volClouds init failed:', e); return null })
      : Promise.resolve<VolumetricClouds | null>(null),
    // On phones and the landing (#708), defer FroxelFog 3D volume allocation until fog/rain/overcast weather actually activates (#255).
    eagerFroxelFog && froxelFogAsked && hasCompute && !phone && !globalThis.VW_LANDING
      ? import('../../../../../engine/page/froxel-fog.ts')
          .then(({ createFroxelFog }) => createFroxelFog(device, bootSpec.froxelDims))
          .catch((e) => { console.warn('froxelFog init failed:', e); return null })
      : Promise.resolve<FroxelFogPass | null>(null),
    eagerGi && giAlloc && hasCompute
      ? import('../../../../../engine/page/gi.ts')
          .then(({ createVoxelGI }) => createVoxelGI(device, giOptions(halfInitMax)))
          .catch((e) => { console.warn('gi init failed:', e); return null })
      : Promise.resolve<VoxelGIPass | null>(null),
    eagerSpace ? import('../../../../../engine/page/space.ts').then(({ space }) => space(device, gpu.sceneFormat)) : Promise.resolve<Space | null>(null),
    eagerAll && BAY_ON && CATENARY_WIRES_ON
      ? import('../../../../../engine/page/catenary-wires.ts')
          .then(({ createCatenaryWires }) => createCatenaryWires(device, gpu.sceneFormat, { shadowResolution: phone ? 512 : 1024 }))
          .catch((e) => { console.warn('catenaryWires init failed:', e); return null })
      : Promise.resolve<CatenaryWires | null>(null),
    eagerAll && ambientAirWanted && !bootFastShade
      ? import('../../../../../engine/page/ambient-air.ts')
          .then(({ createAmbientAir }) => createAmbientAir(device, gpu.sceneFormat, deferPass))
          .catch((e) => { console.warn('ambientAir init failed:', e); return null })
      : Promise.resolve<AmbientAir | null>(null),
    eagerRestir && restirAlloc && hasCompute
      ? Promise.all([marchPromise, import('../../../../../engine/page/restir.ts')]).then(([m, { createRestirDI }]) =>
          createRestirDI(device, restirOptions(halfInitMax, m))
            .catch((e) => { console.warn('restir init failed:', e); return null }))
      : Promise.resolve<RestirDIPass | null>(null),
    eagerAll ? import('../../../../../engine/page/crumbs.ts').then(({ crumbs }) => crumbs(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Crumbs | null>(null),
    eagerAll ? import('../../../../../engine/page/puffs.ts').then(({ puffs }) => puffs(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Puffs | null>(null),
    eagerAll ? import('../../../../../engine/page/water.ts').then(({ flowing }) => flowing(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Flowing | null>(null),
    eagerAll ? import('../../../../../engine/page/under.ts').then(({ under }) => under(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Under | null>(null),
    eagerAll ? import('../../../../../engine/page/tracks.ts').then(({ tracks }) => tracks(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Tracks | null>(null),
    releasedPromise,
    eagerCluster && clusterLightsEnabled
      ? marchPromise.then((m) => m.localLights.initClustered().catch((e) => { console.warn('clusterLights init failed:', e); clusterLightsEnabled = false; return null }))
      : Promise.resolve(null),
  ])

  // Eagerly construct march-dependent overlay passes only when workbench (`eagerAll`) or `?fog=` (`eagerFog`) requires them before Frame 1.
  const [initFalling, initMarine, initFolk, initStaff, initCarWheels] = await Promise.all([
    eagerAll ? import('../../../../../engine/page/pieces.ts').then(({ pieces }) => pieces(device, gpu.sceneFormat, march, deferPass)) : Promise.resolve<Pieces | null>(null),
    eagerFog ? import('../../../../../engine/page/fog.ts').then(({ fog }) => fog(device, gpu.sceneFormat, march, { defer: false })) : Promise.resolve<Fog | null>(null),
    eagerAll ? import('../../../../../engine/page/people.ts').then(({ people }) => people(device, gpu.sceneFormat, march, deferPass)) : Promise.resolve<People | null>(null),
    eagerAll ? import('../../../../../engine/page/wand.ts').then(({ wand }) => wand(device, gpu.sceneFormat, march, core, controls, over, deferPass)) : Promise.resolve<Wand | null>(null),
    eagerAll ? import('../../../../../engine/page/wheels.ts').then(({ wheels }) => wheels(device, gpu.sceneFormat, march.localLights.buffer, march.tubeLights.buffer, { ...deferPass, world: () => ({ globals: march.globals, sunMap: march.sun.all }) })) : Promise.resolve<Wheels | null>(null),
  ])

  let planetOpening: Promise<void> | null = null
  let skyEggsOpening: Promise<void> | null = null
  let catenaryOpening: Promise<void> | null = null
  let groundTrailsOpening: Promise<void> | null = null
  let brickSurfaceOpening: Promise<void> | null = null
  let windFieldOpening: Promise<void> | null = null
  let clothBannersOpening: Promise<void> | null = null
  let ambientAirOpening: Promise<void> | null = null
  let drivingVfxOpening: Promise<void> | null = null
  let racingRibbonOpening: Promise<void> | null = null
  let roosterParticlesOpening: Promise<void> | null = null
  let shallowWaterOpening: Promise<void> | null = null
  let debrisParticlesOpening: Promise<void> | null = null
  let gpuSmokeOpening: Promise<void> | null = null
  let gpuSdfOpening: Promise<void> | null = null
  let furnitureOpening: Promise<void> | null = null
  let skyLutOpening: Promise<void> | null = null
  let clusterOpening: Promise<void> | null = null
  let taaOpening: Promise<void> | null = null
  let taaFailed = false
  let dynShadowsOpening: Promise<void> | null = null
  let giOpening: Promise<void> | null = null
  let froxelFogOpening: Promise<void> | null = null
  let volCloudsGrowing: Promise<void> | null = null
  let restirOpening: Promise<void> | null = null
  let heroWarming: Promise<HeroRenderer> | undefined
  let heroLoading: Promise<HeroRenderer> | undefined
  let destroyed = false
  const isStopped = () => destroyed || deps.getLost()

  let firstPicturedResolve: (() => void) | null = null
  let nearPicturedResolve: (() => void) | null = null
  const firstPicture = new Promise<void>((r) => { firstPicturedResolve = r })
  const nearPicture = new Promise<void>((r) => { nearPicturedResolve = r })
  let loaderFinished!: () => void
  const loaderDone = new Promise<void>((r) => { loaderFinished = r })
  let loaderDismissed = false

  // Yields one frame + 50 ms past `nearPicture` on static SF realms so `firstPicture` paints and `loading.done()` starts dissolving before Tier 2 chunks & warmup fetch.
  const afterNearPaint = LOCAL
    ? nearPicture.then(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(() => { ctrl.nearPainted = true; r() }, 50))))
    : nearPicture.then(() => { ctrl.nearPainted = true })
  // Resolves after the loader's 950 ms dissolve clears (`loading.done()`), keeping heavy background fetches off the dissolve animation and off arrival map downloads (#840).
  // The arrival releases it early (`releaseBehindLoader`) so that all of it loads behind the loader instead of under the map and the player.
  let releaseEarly!: () => void
  const releasedEarly = new Promise<void>((r) => { releaseEarly = r })
  let heldForArrival = false
  const afterLoaderGone = LOCAL ? loaderDone.then(() => new Promise<void>((r) => setTimeout(r, 1000))) : nearPicture
  const afterDissolve = LOCAL ? Promise.race([afterLoaderGone, releasedEarly]) : nearPicture

  // The world is heard once the loader has gone (#1271): the arrival sets the sound up behind the held loader, and a tap
  // there started the city's beds, birds and all, before there was anything to see.
  let loaderGone = false
  void afterLoaderGone.then(() => { loaderGone = true })

  const vehicleAcoustics = query.get('acoustics') !== '0'
  // Settings -> Engine sound (#715): the shared engine beds, or each combustion car's own simulated engine.
  // `?engines=sim` starts on Simulated for this visit; a choice made in Settings is kept.
  const ENGINE_SOUNDS: readonly EngineSound[] = ['shared', 'sim']
  const initialEngineSound: EngineSound = (() => {
    if (query.get('engines') === 'sim') return 'sim'
    try { return save.prefs.getItem('vw.engineSound') === 'sim' ? 'sim' : 'shared' } catch { return 'shared' }
  })()
  const soundEnabled = query.get('sound') !== '0'
  const soundQuery = new URLSearchParams(query)
  if (podiumHost) soundQuery.set('radio_providers', 'fm')
  let audioPrefs: AudioPrefs = loadAudioPrefs()
  const audioListeners = new Set<(prefs: AudioPrefs) => void>()
  const setAudioPrefs = (patch: AudioPrefsPatch): AudioPrefs => {
    const next = sanitizeAudioPrefs({ ...audioPrefs, ...patch }, audioPrefs)
    audioPrefs = ctrl.soundVoice?.setVolume ? ctrl.soundVoice.setVolume(next) : saveAudioPrefs(next)
    for (const fn of audioListeners) fn(audioPrefs)
    return audioPrefs
  }
  const audio = {
    get: () => audioPrefs,
    set: setAudioPrefs,
    subscribe: (fn: (prefs: AudioPrefs) => void) => { audioListeners.add(fn); return () => { audioListeners.delete(fn) } },
  }
  let radioPickerPromise: Promise<RadioPicker> | null = null
  const audioOwner: SharedAudioOwner = deps.sharedAudio ?? {
    ears: null,
    soundVoice: null,
    soundPromise: null,
    silenceAudioFn: null,
  }

  const currentHalfSize = (): [number, number] => [
    Math.max(1, (Math.max(1, Math.round((canvas.width || initMax[0]) * deps.getScale())) + 1) >> 1),
    Math.max(1, (Math.max(1, Math.round((canvas.height || initMax[1]) * deps.getScale())) + 1) >> 1),
  ]

  const ensurePlanet = (): Promise<void> => {
    if (destroyed || ctrl.planet) return Promise.resolve()
    if (planetOpening) return planetOpening
    return (planetOpening = import('../../../../../engine/page/space.ts')
      .then(({ space }) => space(device, gpu.sceneFormat))
      .then(
        (p) => { if (destroyed) { p.destroy?.(); return } ctrl.planet = p },
        (e: unknown) => { console.warn('space lazy init failed:', e) },
      )
      .finally(() => { planetOpening = null }))
  }

  const ensureSkyEggs = (): Promise<void> => {
    if (destroyed || ctrl.skyEggs) return Promise.resolve()
    if (skyEggsOpening) return skyEggsOpening
    return (skyEggsOpening = import('../../../../../engine/page/eggs-sky.ts')
      .then(({ eggSky }) => eggSky(device, gpu.sceneFormat, march))
      .then(
        (p) => { if (destroyed) { p.destroy?.(); return } ctrl.skyEggs = p },
        (e: unknown) => { console.warn('eggSky lazy init failed:', e) },
      )
      .finally(() => { skyEggsOpening = null }))
  }

  /** The street's lamps, signs and poles in their true shapes (#1450): the makers leave their cells out, so this opens with the world. */
  const ensureFurniture = (): Promise<void> => {
    if (destroyed || !BAY_ON || !FURNITURE_ON || furnitureView()) return Promise.resolve()
    return (furnitureOpening ??= openFurniture({
      view: async () => (await import('../../../../../engine/page/street-furniture-view.ts')).createFurnitureView(device, gpu.sceneFormat, furniture, { phone }),
      sparks: async () => (await import('../../../../../engine/page/street-sparks.ts')).createSparksView(device, gpu.sceneFormat, furniture),
      cells: () => world.showFurnitureCells(), lost: isStopped,
    }))
  }

  const ensureCatenaryWires = (): Promise<void> => {
    if (destroyed || !BAY_ON || !CATENARY_WIRES_ON || ctrl.catenaryWires) return Promise.resolve()
    if (catenaryOpening) return catenaryOpening
    return (catenaryOpening = import('../../../../../engine/page/catenary-wires.ts')
      .then(({ createCatenaryWires }) => createCatenaryWires(device, gpu.sceneFormat, { shadowResolution: phone ? 512 : 1024 }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.catenaryWires = p; march.setExternalPasses({ catenaryWires: p }) },
        (e: unknown) => { console.warn('catenaryWires lazy init failed:', e); ctrl.catenaryEnabled = false },
      )
      .finally(() => { catenaryOpening = null }))
  }

  let groundTrailsFailed = false
  const ensureGroundTrails = (): Promise<void> => {
    if (destroyed || !groundTrailsWanted || groundTrailsFailed || ctrl.groundTrails) return Promise.resolve()
    if (groundTrailsOpening) return groundTrailsOpening
    const spec = qualitySpecFor(deps.getActiveTier(), phone)
    const dim = (phone || deps.getActiveFeatures().fastShade || spec.groundTrails === 'low') ? GROUND_TRAIL_LOW_DIM : GROUND_TRAIL_HIGH_DIM
    return (groundTrailsOpening = import('../../../../../engine/page/ground-trails.ts')
      .then(({ createGroundTrails }) => createGroundTrails(device, { dim }))
      .then(
        (pass) => { if (destroyed) { pass.destroy(); return } ctrl.groundTrails = pass; march.setExternalPasses({ groundTrails: pass }) },
        (e: unknown) => { groundTrailsFailed = true; console.warn('groundTrails lazy init failed:', e) },
      )
      .finally(() => { groundTrailsOpening = null }))
  }

  let brickSurfaceFailed = false
  const ensureBrickSurface = (): Promise<void> => {
    if (destroyed || !brickSurfaceWanted || brickSurfaceFailed || ctrl.brickSurface) return Promise.resolve()
    if (brickSurfaceOpening) return brickSurfaceOpening
    const spec = qualitySpecFor(deps.getActiveTier(), phone)
    const preset = (phone || spec.brickSurface === 'low') ? 'low' : 'high'
    return (brickSurfaceOpening = import('../../../../../engine/page/brick-surface.ts')
      .then(({ createBrickSurface }) => createBrickSurface(device, { preset }))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          ctrl.brickSurface = pass
          world.onSectorReady = (sx, sy, sz, editBox) => { ctrl.brickSurface?.notifySectorReady(sx, sy, sz, editBox) }
          march.setExternalPasses({ brickSurface: pass })
        },
        (e: unknown) => { brickSurfaceFailed = true; console.warn('brickSurface lazy init failed:', e) },
      )
      .finally(() => { brickSurfaceOpening = null }))
  }

  let windFieldFailed = false
  const ensureWindField = (): Promise<void> => {
    if (destroyed || !windFieldWanted || windFieldFailed || ctrl.windField) return Promise.resolve()
    if (windFieldOpening) return windFieldOpening
    return (windFieldOpening = import('../../../../../engine/page/wind-field.ts')
      .then(({ createWindField }) => createWindField(device))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          ctrl.windField = pass
          march.setExternalPasses({ windField: pass })
        },
        (e: unknown) => { windFieldFailed = true; console.warn('windField lazy init failed:', e) },
      )
      .finally(() => { windFieldOpening = null }))
  }

  let clothBannersFailed = false
  const ensureClothBanners = (): Promise<void> => {
    if (destroyed || !clothBannersWanted || clothBannersFailed || ctrl.clothBanners) return Promise.resolve()
    if (clothBannersOpening) return clothBannersOpening
    return (clothBannersOpening = import('../../../../../engine/page/cloth-banners.ts')
      .then(({ createClothBanners }) => createClothBanners(device, gpu.sceneFormat))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          ctrl.clothBanners = pass
        },
        (e: unknown) => { clothBannersFailed = true; console.warn('clothBanners lazy init failed:', e) },
      )
      .finally(() => { clothBannersOpening = null }))
  }

  let ambientAirFailed = false
  const ensureAmbientAir = (): Promise<void> => {
    if (destroyed || !ambientAirWanted || ambientAirFailed || ctrl.ambientAir) return Promise.resolve()
    if (ambientAirOpening) return ambientAirOpening
    return (ambientAirOpening = import('../../../../../engine/page/ambient-air.ts')
      .then(({ createAmbientAir }) => createAmbientAir(device, gpu.sceneFormat))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.ambientAir = p },
        (e: unknown) => { ambientAirFailed = true; console.warn('ambientAir lazy init failed:', e) },
      )
      .finally(() => { ambientAirOpening = null }))
  }

  let drivingVfxFailed = false
  const ensureDrivingVfx = (): Promise<void> => {
    if (destroyed || stageWorkbench || drivingVfxFailed || ctrl.drivingVfx) return Promise.resolve()
    if (drivingVfxOpening) return drivingVfxOpening
    return (drivingVfxOpening = import('../../../../../engine/page/driving-vfx.ts')
      .then(({ createDrivingVfx }) => createDrivingVfx(device, gpu.sceneFormat))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.drivingVfx = p },
        (e: unknown) => { drivingVfxFailed = true; console.warn('drivingVfx lazy init failed:', e) },
      )
      .finally(() => { drivingVfxOpening = null }))
  }

  let racingRibbonFailed = false
  const ensureRacingRibbon = (): Promise<void> => {
    if (destroyed || stageWorkbench || racingRibbonFailed || ctrl.racingRibbon) return Promise.resolve()
    if (racingRibbonOpening) return racingRibbonOpening
    return (racingRibbonOpening = import('../../../../../engine/page/racing/racing-line.ts')
      .then(({ createRacingRibbon }) => createRacingRibbon(device, gpu.sceneFormat))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.racingRibbon = p },
        (e: unknown) => { racingRibbonFailed = true; console.warn('racingRibbon lazy init failed:', e) },
      )
      .finally(() => { racingRibbonOpening = null }))
  }

  let roosterParticlesFailed = false
  const ensureRoosterParticles = (): Promise<void> => {
    if (destroyed || stageWorkbench || !hasCompute || roosterParticlesFailed || ctrl.roosterParticles) return Promise.resolve()
    if (roosterParticlesOpening) return roosterParticlesOpening
    return (roosterParticlesOpening = import('../../../../../engine/page/gpu-particles.ts')
      .then(({ createGpuParticles }) => createGpuParticles(device, {
        capacity: phone ? 1024 : 4096,
        maxSpawnsPerFrame: phone ? 256 : 512,
        colorFormat: gpu.sceneFormat,
        reactiveTarget: true,
      }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.roosterParticles = p },
        (e: unknown) => { roosterParticlesFailed = true; console.warn('roosterParticles lazy init failed:', e) },
      )
      .finally(() => { roosterParticlesOpening = null }))
  }

  const ensureShallowWaterWakes = (): Promise<void> => {
    if (destroyed || stageWorkbench || !hasCompute || phone || query.get('quality') === 'min' || query.get('wakes') === '0' || ctrl.shallowWaterWakes) return Promise.resolve()
    if (shallowWaterOpening) return shallowWaterOpening
    return (shallowWaterOpening = import('../../../../../engine/page/water.ts')
      .then(({ createShallowWaterWakes }) => createShallowWaterWakes(device, {
        colorFormat: gpu.sceneFormat,
        enabled: !phone,
      }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.shallowWaterWakes = p },
        (e: unknown) => { console.warn('shallowWaterWakes lazy init failed:', e) },
      )
      .finally(() => { shallowWaterOpening = null }))
  }

  const ensureDebrisParticles = (): Promise<void> => {
    if (destroyed || stageWorkbench || !hasCompute || query.get('debris_gpu') === '0' || ctrl.debrisParticles) return Promise.resolve()
    if (debrisParticlesOpening) return debrisParticlesOpening
    return (debrisParticlesOpening = import('../../../../../engine/page/gpu-particles.ts')
      .then(({ createGpuParticles }) => createGpuParticles(device, {
        capacity: phone ? 2048 : 16384,
        maxSpawnsPerFrame: phone ? 512 : 4096,
        colorFormat: gpu.sceneFormat,
        reactiveTarget: true,
      }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.debrisParticles = p },
        (e: unknown) => { console.warn('debrisParticles lazy init failed:', e) },
      )
      .finally(() => { debrisParticlesOpening = null }))
  }

  const ensureGpuSmokeGrid = (): Promise<void> => {
    if (destroyed || stageWorkbench || !hasCompute || phone || query.get('quality') === 'min' || query.get('smokegrid') === '0' || ctrl.gpuSmokeGrid) return Promise.resolve()
    if (gpuSmokeOpening) return gpuSmokeOpening
    return (gpuSmokeOpening = import('../../../../../engine/page/smoke-grid.ts')
      .then(({ createGpuSmokeGrid }) => createGpuSmokeGrid(device, {
        colorFormat: gpu.sceneFormat,
        enabled: !phone,
      }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.gpuSmokeGrid = p },
        (e: unknown) => { console.warn('gpuSmokeGrid lazy init failed:', e) },
      )
      .finally(() => { gpuSmokeOpening = null }))
  }

  const ensureGpuSdfSculpt = (): Promise<void> => {
    if (destroyed || stageWorkbench || !hasCompute || ctrl.gpuSdfSculpt) return Promise.resolve()
    if (gpuSdfOpening) return gpuSdfOpening
    return (gpuSdfOpening = import('../../../../../engine/page/sdf-sculpt.ts')
      .then(({ createGpuSdfSculpt }) => createGpuSdfSculpt(device, {
        colorFormat: gpu.sceneFormat,
        enabled: true,
      }))
      .then(
        (p) => { if (destroyed) { p.destroy(); return } ctrl.gpuSdfSculpt = p },
        (e: unknown) => { console.warn('gpuSdfSculpt lazy init failed:', e) },
      )
      .finally(() => { gpuSdfOpening = null }))
  }

  const ensureSkyLut = (): Promise<void> => {
    if (destroyed || !ctrl.skyLutEnabled || !hasCompute || ctrl.skyLut) return Promise.resolve()
    if (skyLutOpening) return skyLutOpening
    return (skyLutOpening = import('../../../../../engine/page/sky-lut.ts')
      .then(({ createSkyLut }) => createSkyLut(device))
      .then(
        (pass) => { if (destroyed) { pass.destroy(); return } ctrl.skyLut = pass; march.setExternalPasses({ skyLut: pass }) },
        (e: unknown) => { console.warn('skyLut lazy init failed:', e); ctrl.skyLutEnabled = false },
      )
      .finally(() => { skyLutOpening = null }))
  }

  const ensureClusterLights = (): Promise<void> => {
    if (destroyed || !ctrl.clusterLightsEnabled || !hasCompute || march.localLights.clustered) return Promise.resolve()
    if (clusterOpening) return clusterOpening
    return (clusterOpening = march.localLights.initClustered().then(
      () => {},
      (e: unknown) => { console.warn('clusterLights lazy init failed:', e); ctrl.clusterLightsEnabled = false },
    ).finally(() => { clusterOpening = null }))
  }

  const resetGi = () => {
    ctrl.giNeedsReset = true
    ctrl.giForceFullFrames = 2
    ctrl.giPass?.reset()
    deps.onResetGi?.()
  }

  const resetRestir = () => {
    ctrl.restirNeedsReset = true
    ctrl.restirPass?.reset()
    deps.onResetRestir?.()
  }

  const resetVolumetrics = () => {
    ctrl.volCloudsNeedsReset = true
    ctrl.froxelFogNeedsReset = true
    ctrl.volClouds?.reset()
    ctrl.froxelFog?.reset()
    deps.onResetVolumetrics?.()
    resetGi()
    resetRestir()
  }

  const resetTaa = () => {
    ctrl.taaNeedsReset = true
    ctrl.prevOverlayValid = false
    ctrl.taaPass?.reset()
    deps.onResetTaa?.()
    resetVolumetrics()
  }

  const isWebKitUa = typeof navigator !== 'undefined'
    && /AppleWebKit/i.test(navigator.userAgent ?? '')
    && !/(?:Chrome|Chromium|Edg|OPR|Firefox)\//i.test(navigator.userAgent ?? '')

  const ensureTaa = (want: UpscaleMode): Promise<void> => {
    if (destroyed) return Promise.resolve()
    ctrl.pendingUpscaleMode = want
    if (isWebKitUa && ctrl.heroRenderer?.warmMode) {
      const heroFull = qualitySpecFor(deps.getActiveTier(), phone).heroSurface === 'full'
      void ctrl.heroRenderer.warmMode({
        velocityMode: want !== 'off' ? 'colourVel' : 'colour',
        detailAtlas: ctrl.heroSurfaceMaskOn && !phone && heroFull,
      })
    }
    if (ctrl.taaPass || taaFailed || !hasCompute) return Promise.resolve()
    if (taaOpening) return taaOpening
    const targetSize: [number, number] = [Math.max(initMax[0], canvas.width || 1280), Math.max(initMax[1], canvas.height || 720)]
    return (taaOpening = import('../../../../../engine/page/taa.ts')
      .then(({ createTaa }) =>
        createTaa(device, targetSize, {
          depthHistory: qualitySpecFor(deps.getActiveTier(), phone).taaMeta && !deps.getActiveFeatures().fastShade,
          prepared: BUDGET.taaPrepared && query.get('tsr') !== 'legacy',
        }))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          ctrl.taaPass = pass
          march.setExternalPasses({ taa: pass })
          ctrl.upscaleMode = ctrl.pendingUpscaleMode
          ctrl.taaEnabled = ctrl.upscaleMode !== 'off'
          deps.onUpscaleReady?.(ctrl.upscaleMode, ctrl.taaEnabled)
          resetTaa()
        },
        (e: unknown) => {
          if (destroyed) return
          console.warn('taa lazy init failed:', e)
          taaFailed = true
          ctrl.upscaleMode = 'off'
          ctrl.taaEnabled = false
          if (isWebKitUa && ctrl.heroRenderer?.warmMode) {
            const heroFull = qualitySpecFor(deps.getActiveTier(), phone).heroSurface === 'full'
            void ctrl.heroRenderer.warmMode({ velocityMode: 'colour', detailAtlas: ctrl.heroSurfaceMaskOn && !phone && heroFull })
          }
          deps.onTaaFailed?.()
        },
      )
      .finally(() => { taaOpening = null }))
  }

  const ensureDynShadows = (size = qualitySpecFor(deps.getActiveTier(), phone).dynShadowSize): Promise<void> => {
    if (destroyed || !ctrl.dynShadowsEnabled) return Promise.resolve()
    if (ctrl.dynShadows && ctrl.dynShadowsSize === size) return Promise.resolve()
    if (dynShadowsOpening) return dynShadowsOpening
    return (dynShadowsOpening = import('../../../../../engine/page/dynamic-shadows.ts')
      .then(({ createDynamicShadows }) => createDynamicShadows(device, size, dynShadowOpts))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          const prev = ctrl.dynShadows
          ctrl.dynShadows = pass
          ctrl.dynShadowsSize = size
          march.setExternalPasses({ dynShadows: pass })
          prev?.destroy()
        },
        (e: unknown) => { if (destroyed) return; console.warn('dynShadows lazy init failed:', e); ctrl.dynShadowsEnabled = false },
      )
      .finally(() => { dynShadowsOpening = null }))
  }

  const ensureGiPass = (): Promise<void> => {
    if (destroyed || ctrl.giPass || !hasCompute) return Promise.resolve()
    if (giOpening) return giOpening
    return (giOpening = import('../../../../../engine/page/gi.ts')
      .then(({ createVoxelGI }) => createVoxelGI(device, giOptions(currentHalfSize())))
      .then(
        (pass) => { if (destroyed) { pass.destroy(); return } ctrl.giPass = pass; march.setExternalPasses({ gi: pass }); resetGi() },
        (e: unknown) => { if (!destroyed) console.warn('gi lazy init failed:', e) },
      )
      .finally(() => { giOpening = null }))
  }

  const ensureFroxelFog = (dims: readonly [number, number, number] = qualitySpecFor(deps.getActiveTier(), phone).froxelDims): Promise<void> => {
    if (destroyed || !ctrl.froxelFogEnabled || !hasCompute) return Promise.resolve()
    if (ctrl.froxelFog && ctrl.froxelFog.dims[0] === dims[0] && ctrl.froxelFog.dims[1] === dims[1] && ctrl.froxelFog.dims[2] === dims[2]) return Promise.resolve()
    if (froxelFogOpening) return froxelFogOpening
    return (froxelFogOpening = import('../../../../../engine/page/froxel-fog.ts')
      .then(({ createFroxelFog }) => createFroxelFog(device, dims))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          const prev = ctrl.froxelFog
          ctrl.froxelFog = pass
          ctrl.froxelFogNeedsReset = true
          deps.onFroxelFogReset?.()
          march.setExternalPasses({ froxelFog: pass })
          prev?.destroy()
        },
        (e: unknown) => { if (destroyed) return; console.warn('froxelFog lazy init failed:', e); ctrl.froxelFogEnabled = false },
      )
      .finally(() => { froxelFogOpening = null }))
  }

  const ensureVolClouds = (): Promise<void> => {
    if (destroyed || ctrl.volClouds || !ctrl.volCloudsEnabled || !hasCompute) return Promise.resolve()
    if (volCloudsGrowing) return volCloudsGrowing
    const scale = deps.getScale()
    const needW = Math.max(renderMax[0], Math.round((canvas.width || 1280) * scale))
    const needH = Math.max(renderMax[1], Math.round((canvas.height || 720) * scale))
    return (volCloudsGrowing = import('../../../../../engine/page/volumetric-clouds.ts')
      .then(({ createVolumetricClouds }) => createVolumetricClouds(device, [needW, needH]))
      .then(
        (pass) => {
          if (destroyed) { pass.destroy(); return }
          ctrl.volClouds = pass
          ctrl.volCloudsMax = [needW, needH]
          ctrl.volCloudsNeedsReset = true
          march.setExternalPasses({ volClouds: pass })
          deps.onVolCloudsReset?.()
        },
        (e: unknown) => { if (destroyed) return; console.warn('volClouds lazy init failed:', e); ctrl.volCloudsEnabled = false },
      )
      .finally(() => { volCloudsGrowing = null }))
  }

  const ensureVolCloudsSize = (needW: number, needH: number) => {
    if (destroyed || !ctrl.volCloudsEnabled || !hasCompute || volCloudsGrowing || (needW <= ctrl.volCloudsMax[0] && needH <= ctrl.volCloudsMax[1])) return
    const nextMax: [number, number] = [Math.max(ctrl.volCloudsMax[0], needW), Math.max(ctrl.volCloudsMax[1], needH)]
    volCloudsGrowing = import('../../../../../engine/page/volumetric-clouds.ts')
      .then(({ createVolumetricClouds }) => createVolumetricClouds(device, nextMax))
      .then(
        (nextPass) => {
          if (destroyed) { nextPass.destroy(); return }
          const oldPass = ctrl.volClouds
          ctrl.volClouds = nextPass
          ctrl.volCloudsMax = nextMax
          march.setExternalPasses({ volClouds: nextPass })
          oldPass?.destroy()
        },
        (e: unknown) => { if (!destroyed) console.warn('volClouds resize failed:', e) },
      )
      .finally(() => { volCloudsGrowing = null })
  }

  const ensureRestirPass = (): Promise<void> => {
    if (destroyed || ctrl.restirPass || !hasCompute) return Promise.resolve()
    if (restirOpening) return restirOpening
    return (restirOpening = import('../../../../../engine/page/restir.ts')
      .then(({ createRestirDI }) => createRestirDI(device, restirOptions(currentHalfSize(), march)))
      .then(
        (pass) => { if (destroyed) { pass.destroy(); return } ctrl.restirPass = pass; march.setExternalPasses({ restir: pass }); resetRestir() },
        (e: unknown) => { if (!destroyed) console.warn('restir lazy init failed:', e) },
      )
      .finally(() => { restirOpening = null }))
  }

  const fetchCarAsset = carsPackFetch(LOCAL?.street?.cars, LOCAL?.packs, fetchStored)
  const startHeroRenderer = (): Promise<HeroRenderer> =>
    Promise.all([import('../../../../../engine/page/hero-mesh.ts'), import('../../../../../engine/page/hero-vehicle.ts')])
      .then(([hm, hv]) => {
        ctrl.heroMeshMod = hm
        ctrl.heroVehicleMod = hv
        hm.setHeroSurfaceMaskTier(phone)
        hm.setHeroSurfaceMask(ctrl.heroSurfaceMaskOn)
        const upscaleNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
        const taaOn = ctrl.taaEnabled || upscaleNow !== 'off'
        const fastShadeOn = deps.getActiveFeatures().fastShade
        const heroFull = qualitySpecFor(deps.getActiveTier(), phone).heroSurface === 'full'
        const podiumOn = getPodiumActive()
        // A release's cars (`.hms`, LODs, masks) come from `cars.pack` when packed (#1112), else stored Brotli copies (#1113).
        return hm.createHeroRenderer(device, fetchCarAsset, gpu.sceneFormat, {
          velocityMode: isWebKitUa ? (taaOn ? 'colourVel' : 'colour') : 'both',
          aux: !fastShadeOn,
          mirrored: podiumOn,
          detailAtlas: ctrl.heroSurfaceMaskOn && !phone && heroFull,
          damageEager: true,
          backgroundSecondary: !isWebKitUa,
        })
      })
      .then((renderer) => {
        if (destroyed) { renderer.destroy(); throw new Error('pipeline controller destroyed') }
        return (ctrl.heroRenderer = renderer)
      })
  const loadHeroRenderer = (mode?: 'warm'): Promise<HeroRenderer> => {
    if (destroyed) return Promise.reject(new Error('pipeline controller destroyed'))
    if (heroLoading) return heroLoading
    if (mode === 'warm') return (heroWarming ??= startHeroRenderer())
    // StreetMesh remembers a failed model. Cars joining a failed warmup share one real attempt (#1457).
    const attempt = heroWarming?.catch(startHeroRenderer) ?? startHeroRenderer()
    heroWarming = undefined
    return (heroLoading = attempt.catch((error: unknown) => { heroLoading = undefined; throw error }))
  }

  const ensurePodiumRefl = () => {
    if (destroyed || !getPodiumActive() || ctrl.podiumRefl) return
    void import('../../../../../engine/page/podium-refl.ts').then(({ createPodiumReflection }) => {
      if (!destroyed && !ctrl.podiumRefl) ctrl.podiumRefl = createPodiumReflection(gpu, gpu.sceneFormat)
    })
  }

  const applyHeroSurfaceMask = (on: boolean): boolean => {
    ctrl.heroSurfaceMaskOn = on
    return ctrl.heroMeshMod ? ctrl.heroMeshMod.setHeroSurfaceMask(on) : ctrl.heroSurfaceMaskOn
  }

  // Smoke that meets walls (#166, smoke-grid.ts): its 32^3 grid knows what is solid via batched `world_solid_box`
  // so recentering never allocates 512 KB `Ground::kept` sectors or thrashes phone caches. `?smokegrid=0` leaves it out.
  const bindSmokeSolidSampler = (s: Puffs) => {
    if (query.get('smokegrid') === '0') return
    const solidBox = typeof core.world_solid_box === 'function'
      ? (ox: number, oy: number, oz: number, step: number, nx: number, ny: number, nz: number, out: Uint8Array) => {
          const ptr = core.world_solid_box!(ox, oy, oz, step, nx, ny, nz)
          const n = nx * ny * nz
          if (ptr && n > 0) out.set(wasmView(Uint8Array, core.memory, ptr, n))
        }
      : undefined
    const solidOne = typeof core.world_solid === 'function'
      ? (x: number, y: number, z: number) => core.world_solid!(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
      : (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
    s.setSolidSampler(solidOne, solidBox)
  }

  // Warm all deferred non-Frame-1 GPU pipelines for the active preset + time-of-day sequentially across paced slices.
  // `warmActiveShadersBehindLoader()` runs gently behind the SF `'shaders'` loader stage (1 slice per rAF,
  // handing off remaining slices seamlessly to `startSecondaryWarmup()` on Skip or `maxMs` timeout).
  const gpuPipelines = (): GpuPipelinesTelemetry | undefined =>
    (gpu as Gpu & { pipelines?: GpuPipelinesTelemetry }).pipelines

  const externalWarmProviders = new Map<string, ShaderWarmupProvider>()
  let secondarySlices: readonly (() => unknown)[] | null = null
  let slicesIncludeFirst5m = false
  const overlaySlicesAdded = new Set<string>()
  let nextSliceIndex = 0
  let compiledSlices = 0
  let shaderPhase: ShaderWarmupStatus['phase'] = 'boot'
  let shadersReady = false
  let shadersSkipped = false
  let warmStartedAt = 0
  let warmFinishedAt = 0
  let loaderWarmActive = false
  let loaderWarmStopped = false
  let loaderWarmPromise: Promise<void> | null = null
  let loaderLoopPromise: Promise<void> | null = null
  let backgroundWarmStarted = false

  const shaders: ShaderWarmupStatus = {
    get ready() { return shadersReady },
    get skipped() { return shadersSkipped },
    get phase() { return shaderPhase },
    get compiled() { return compiledSlices },
    get total() { return secondarySlices?.length ?? 0 },
    get durationMs() {
      if (warmStartedAt === 0) return 0
      const end = shadersReady ? warmFinishedAt : performance.now()
      return Math.max(0, Math.round(end - warmStartedAt))
    },
    get syncAfterReady() { return gpuPipelines()?.syncAfterReady ?? 0 },
    get peakInFlightPostBoot() { return gpuPipelines()?.peakInFlightPostBoot ?? 0 },
    get latePipelineCompiles() {
      let extra = 0
      for (const p of externalWarmProviders.values()) {
        if (typeof p.latePipelineCompiles === 'number' && Number.isFinite(p.latePipelineCompiles)) extra += Math.max(0, p.latePipelineCompiles)
      }
      return getPipelineRegistrySnapshot(device).latePipelineCompiles + extra
    },
    get warmupFrames() { return getPipelineRegistrySnapshot(device).warmupFrames },
    get warmupCoveredEffects() { return getPipelineRegistrySnapshot(device).warmupCoveredEffects },
  }

  /** Builds the ordered secondary pipeline manifest once for the active preset + current time-of-day. */
  const buildSecondarySlices = (includeFirst5m = slicesIncludeFirst5m): readonly (() => unknown)[] => {
    if (secondarySlices && (!includeFirst5m || slicesIncludeFirst5m)) return secondarySlices
    if (secondarySlices && includeFirst5m && !slicesIncludeFirst5m) {
      // Append `'first5m'` gameplay & Tier-2 overlay passes not already in `secondarySlices` (#1611).
      const extra: (() => unknown)[] = []
      const pushOverlay = (key: string, fn: () => unknown) => {
        if (overlaySlicesAdded.has(key)) return
        overlaySlicesAdded.add(key)
        extra.push(fn)
      }
      pushOverlay('carWheels', () => ctrl.carWheels?.warm?.())
      pushOverlay('falling', () => ctrl.falling?.warm?.())
      pushOverlay('folk', () => ctrl.folk?.warm?.())
      pushOverlay('shade', () => ctrl.shade?.warm?.())
      pushOverlay('roadTracks', () => ctrl.roadTracks?.warm?.())
      pushOverlay('debris', () => ctrl.debris?.warm?.())
      pushOverlay('smoke', () => ctrl.smoke?.warm?.())
      pushOverlay('water', () => ctrl.water?.warm?.())
      pushOverlay('marine', () => ctrl.marine?.warm?.())
      pushOverlay('staff', () => ctrl.staff?.warm?.())
      if (!stageWorkbench) {
        extra.push(() => (!ctrl.drivingVfx ? ensureDrivingVfx() : undefined))
        if (hasCompute && !phone) {
          extra.push(() => (!ctrl.roosterParticles ? ensureRoosterParticles() : undefined))
          extra.push(() => (!ctrl.debrisParticles ? ensureDebrisParticles() : undefined))
          extra.push(() => (!ctrl.shallowWaterWakes ? ensureShallowWaterWakes() : undefined))
          extra.push(() => (!ctrl.gpuSmokeGrid ? ensureGpuSmokeGrid() : undefined))
        }
      }
      slicesIncludeFirst5m = true
      secondarySlices = [...secondarySlices, ...extra]
      gpuPipelines()?.declareWarmSet?.(secondarySlices.length)
      return secondarySlices
    }
    const marchSteps = typeof march.warmSecondarySteps === 'function'
      ? march.warmSecondarySteps()
      : [async () => { march.warmSecondary(); await march.whenWarm() }]
    // Keep every WebGPU pipeline module in its own paced slice (1 module per rAF + delayMs) so WebKit's serial
    // Metal queue never stacks 5–15 shader compilations back-to-back into a multi-second freeze (#903).
    const slices: (() => unknown)[] = [...marchSteps]
    if (typeof farModel.warmSecondary === 'function') {
      slices.push(() => { farModel.warmSecondary?.() })
    }
    if (ctrl.skyLutEnabled && !ctrl.skyLut && hasCompute) {
      slices.push(() => (ctrl.skyLutEnabled && !ctrl.skyLut ? ensureSkyLut() : undefined))
    }
    const initialUpscale = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
    if (initialUpscale !== 'off' && !ctrl.taaPass && hasCompute) {
      slices.push(() => {
        const upscaleModeNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
        return upscaleModeNow !== 'off' && !ctrl.taaPass && hasCompute ? ensureTaa(upscaleModeNow) : undefined
      })
    }
    if (ctrl.dynShadowsEnabled && !ctrl.dynShadows) {
      slices.push(() => (ctrl.dynShadowsEnabled && !ctrl.dynShadows ? ensureDynShadows(qualitySpecFor(deps.getActiveTier(), phone).dynShadowSize) : undefined))
    }
    if (ctrl.clusterLightsEnabled && !march.localLights.clustered && hasCompute) {
      slices.push(() => (ctrl.clusterLightsEnabled && !march.localLights.clustered ? ensureClusterLights() : undefined))
    }
    if (includeFirst5m && ctrl.clusterLightsEnabled && hasCompute) {
      slices.push(() => (march.localLights.clustered ? march.warmClusterShade?.() : undefined))
    }
    if (ctrl.volCloudsEnabled && !ctrl.volClouds && hasCompute) {
      slices.push(() => (ctrl.volCloudsEnabled && !ctrl.volClouds ? ensureVolClouds() : undefined))
    }
    if (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !globalThis.VW_LANDING && hasCompute) {
      slices.push(() => (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !globalThis.VW_LANDING
        ? ensureFroxelFog(qualitySpecFor(deps.getActiveTier(), phone).froxelDims)
        : undefined))
    }
    const activeFeatures = deps.getActiveFeatures()
    const activeSpecNow = qualitySpecFor(deps.getActiveTier(), phone)
    const wantGiNow = activeFeatures.gi && !activeFeatures.fastShade && (!phone || activeSpecNow.gi)
    if ((ctrl.giOverride ?? wantGiNow) && !ctrl.giPass && hasCompute && giParam !== '0') {
      slices.push(() => {
        const feats = deps.getActiveFeatures()
        const sp = qualitySpecFor(deps.getActiveTier(), phone)
        const giNow = feats.gi && !feats.fastShade && (!phone || sp.gi)
        return (ctrl.giOverride ?? giNow) && !ctrl.giPass && hasCompute && giParam !== '0' ? ensureGiPass() : undefined
      })
    }
    if ((ctrl.restirOverride ?? (wantGiNow && (!phone || activeSpecNow.restir) && budgetTier !== 'xr')) && !ctrl.restirPass && hasCompute && restirParam !== '0') {
      slices.push(() => {
        const feats = deps.getActiveFeatures()
        const sp = qualitySpecFor(deps.getActiveTier(), phone)
        const giNow = feats.gi && !feats.fastShade && (!phone || sp.gi)
        const restirNow = giNow && (phone ? sp.restir : (feats.gi === sp.gi ? sp.restir : true))
        return (ctrl.restirOverride ?? (restirNow && budgetTier !== 'xr')) && !ctrl.restirPass && hasCompute && restirParam !== '0' ? ensureRestirPass() : undefined
      })
    }
    const pushInitialOverlay = (key: string, present: boolean, fn: () => unknown) => {
      if (!includeFirst5m && !present) return
      overlaySlicesAdded.add(key)
      slices.push(fn)
    }
    pushInitialOverlay('falling', Boolean(ctrl.falling?.warm), () => ctrl.falling?.warm?.())
    pushInitialOverlay('folk', Boolean(ctrl.folk?.warm), () => ctrl.folk?.warm?.())
    pushInitialOverlay('carWheels', Boolean(ctrl.carWheels?.warm), () => ctrl.carWheels?.warm?.())
    pushInitialOverlay('shade', Boolean(ctrl.shade?.warm), () => ctrl.shade?.warm?.())
    pushInitialOverlay('roadTracks', Boolean(ctrl.roadTracks?.warm), () => ctrl.roadTracks?.warm?.())
    pushInitialOverlay('debris', Boolean(ctrl.debris?.warm), () => ctrl.debris?.warm?.())
    pushInitialOverlay('smoke', Boolean(ctrl.smoke?.warm), () => ctrl.smoke?.warm?.())
    pushInitialOverlay('water', Boolean(ctrl.water?.warm), () => ctrl.water?.warm?.())
    pushInitialOverlay('marine', Boolean(ctrl.marine?.warm), () => ctrl.marine?.warm?.())
    pushInitialOverlay('staff', Boolean(ctrl.staff?.warm), () => ctrl.staff?.warm?.())
    if (BAY_ON && FURNITURE_ON && !furnitureView()) slices.unshift(() => ensureFurniture())
    // Route all Track C lazy pipeline builds through individual paced slices (`runPacedSlices`) rather than
    // unpaced Frame-1 fires so WebKit's serial Metal compile queue never jams at boot (#1594).
    // Always push a stable slice list (gating runtime state inside each callback) so resuming from `nextSliceIndex`
    // across loader/background warmup can never shift indices or skip a slice.
    if (!stageWorkbench) {
      if (windFieldWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.windField && !deps.getActiveFeatures().fastShade && (query.get('wind') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureWindField() : undefined))
      }
      if (groundTrailsWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.groundTrails && !deps.getActiveFeatures().fastShade && (query.get('trails') === '1' || qualitySpecFor(deps.getActiveTier(), phone).groundTrails !== 'off') ? ensureGroundTrails() : undefined))
      }
      if (brickSurfaceWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.brickSurface && !deps.getActiveFeatures().fastShade && (query.get('bricksurf') === '1' || qualitySpecFor(deps.getActiveTier(), phone).brickSurface !== 'off') ? ensureBrickSurface() : undefined))
      }
      if (clothBannersWanted) {
        slices.push(() => (!getPodiumActive() && !ctrl.clothBanners && !deps.getActiveFeatures().fastShade && (query.get('banners') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureClothBanners() : undefined))
      }
      if (includeFirst5m) {
        slices.push(() => (!ctrl.drivingVfx ? ensureDrivingVfx() : undefined))
        // Keep phone VRAM lean: skip eager compute particle/fluid buffers on phones (#1611, performance/SKILL.md).
        if (hasCompute && !phone) {
          slices.push(() => (!ctrl.roosterParticles ? ensureRoosterParticles() : undefined))
          slices.push(() => (!ctrl.debrisParticles ? ensureDebrisParticles() : undefined))
          slices.push(() => (!ctrl.shallowWaterWakes ? ensureShallowWaterWakes() : undefined))
          slices.push(() => (!ctrl.gpuSmokeGrid ? ensureGpuSmokeGrid() : undefined))
        }
      }
    }
    if (ambientAirWanted) {
      slices.push(() => {
        if (deps.getActiveFeatures().fastShade) return undefined
        if (query.get('ambient_air') !== '1' && !qualitySpecFor(deps.getActiveTier(), phone).ambientAir) return undefined
        return ctrl.ambientAir ? ctrl.ambientAir.warm() : ensureAmbientAir()
      })
    }
    if (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires) {
      slices.push(() => (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires ? ensureCatenaryWires() : undefined))
    }
    if (!ctrl.planet) slices.push(() => ensurePlanet())
    if (!ctrl.skyEggs) slices.push(() => ensureSkyEggs())
    slices.push(() => blit.warmFx())
    if (!phone) slices.push(() => blit.warmLook())
    slicesIncludeFirst5m = includeFirst5m
    secondarySlices = slices
    gpuPipelines()?.declareWarmSet?.(slices.length)
    return secondarySlices
  }

  const markShadersReady = (deferMarkReady = false) => {
    if (shadersReady) return
    shadersReady = true
    shaderPhase = 'ready'
    warmFinishedAt = performance.now()
    if (!deferMarkReady) gpuPipelines()?.markReady?.(true)
  }

  const markShadersReadyFinal = () => {
    const slices = secondarySlices
    if (slices !== null && nextSliceIndex >= slices.length) {
      if (!shadersReady) {
        shadersReady = true
        shaderPhase = 'ready'
        warmFinishedAt = performance.now()
      }
    } else if (!isStopped() && !loaderWarmActive) {
      // Warmup did not complete before seal (e.g. early fallback dismiss or skip): keep background warmup running
      // and do not falsely claim `shadersReady = true` (#1611).
      startSecondaryWarmup()
    }
    gpuPipelines()?.markReady?.(true)
  }

  const registerWarmupProvider = (provider: ShaderWarmupProvider): (() => void) => {
    externalWarmProviders.set(provider.id, provider)
    return () => { externalWarmProviders.delete(provider.id) }
  }

  const startSecondaryWarmup = () => {
    if (backgroundWarmStarted || loaderWarmActive || isStopped()) return
    backgroundWarmStarted = true
    const slices = buildSecondarySlices()
    const total = slices.length
    if (nextSliceIndex >= total) {
      markShadersReady()
      return
    }
    shaderPhase = 'background'
    if (warmStartedAt === 0) warmStartedAt = performance.now()
    const prevLoop = loaderLoopPromise
    void (async () => {
      if (prevLoop) {
        await prevLoop
        if (isStopped()) return
        if (nextSliceIndex >= total) {
          markShadersReady()
          return
        }
        const yieldFrame = typeof requestAnimationFrame === 'function'
          ? new Promise<void>((r) => requestAnimationFrame(() => r()))
          : Promise.resolve()
        await yieldFrame
        const gap = secondarySliceDelayMs(phone)
        if (gap > 0) await new Promise<void>((r) => setTimeout(r, gap))
      }
      if (isStopped()) return
      await runPacedSlices(slices, {
        startIndex: nextSliceIndex,
        delayMs: secondarySliceDelayMs(phone),
        isStopped,
        onStep: (idx) => {
          nextSliceIndex = idx + 1
          compiledSlices = Math.min(total, compiledSlices + 1)
          gpuPipelines()?.markWarmStep?.(1)
        },
      })
      if (!isStopped() && nextSliceIndex >= total) {
        markShadersReady()
      }
    })()
  }

  let overlappedPrewarmPromise: Promise<PrewarmBatchResult> | null = null
  let hiddenWarmupPromise: Promise<HiddenWarmupResult> | null = null
  let tier2OverlaysExpected = false
  let tier2OverlaysWarmPromise: Promise<unknown> | null = null
  let tier2OverlaysResolve: ((p: Promise<unknown>) => void) | null = null
  const tier2OverlaysReady = new Promise<Promise<unknown>>((resolve) => { tier2OverlaysResolve = resolve })

  const markTier2OverlaysExpected = () => {
    tier2OverlaysExpected = true
  }
  const setTier2OverlaysWarm = (p: Promise<unknown>) => {
    tier2OverlaysWarmPromise = p
    tier2OverlaysResolve?.(p)
    tier2OverlaysResolve = null
  }

  /**
   * Executes 2 hidden offscreen warmup frames before loader dismiss covering first-5-minute effects
   * (`boost`, `tracers`, `explosions`, `glass`, `rain`) followed by `device.queue.onSubmittedWorkDone()` (#1610).
   */
  const runHiddenWarmup = (): Promise<HiddenWarmupResult> => {
    if (hiddenWarmupPromise) return hiddenWarmupPromise
    if (stageWorkbench || globalThis.VW_LANDING || query.get('shader_warm') === '0' || isStopped()) {
      hiddenWarmupPromise = Promise.resolve({
        frames: 0,
        coveredEffects: [],
        durationMs: 0,
        workDoneMs: 0,
        skipped: true,
      })
      return hiddenWarmupPromise
    }
    hiddenWarmupPromise = (async () => {
      // Wait for overlapped t=0 first-5m pipeline compilations, bounded as a whole so a slow or failing optional pass never stalls loader dismissal (#1610).
      const activeTier = deps.getActiveTier()
      const activeFeats = deps.getActiveFeatures()
      const wantOptics = hasCompute && !activeFeats.fastShade && tierAllows(activeTier, 'med')
      const waitTier2Overlays = tier2OverlaysWarmPromise
        ? tier2OverlaysWarmPromise
        : tier2OverlaysExpected
          ? tier2OverlaysReady.then((p) => p)
          : Promise.resolve()
      const allWarmups = Promise.allSettled([
        overlappedPrewarmPromise ?? Promise.resolve(),
        waitTier2Overlays,
        blit.warmFirst5m?.({ optics: wantOptics, scope: true }),
        blit.warmFx(),
        ctrl.smoke?.warm?.(),
        ctrl.debris?.warm?.(),
        ctrl.drivingVfx ? Promise.resolve() : ensureDrivingVfx(),
      ])
      let warmupTimeoutId: ReturnType<typeof setTimeout> | null = null
      await Promise.race([
        allWarmups,
        new Promise<void>((resolve) => { warmupTimeoutId = setTimeout(resolve, 8000) }),
      ])
      if (warmupTimeoutId !== null) clearTimeout(warmupTimeoutId)
      if (isStopped()) {
        return { frames: 0, coveredEffects: [], durationMs: 0, workDoneMs: 0, skipped: true }
      }
      const warmView = {
        eye: earlyEye,
        forward: [Math.sin(earlyYaw) * Math.cos(earlyPitch), Math.sin(earlyPitch), -Math.cos(earlyYaw) * Math.cos(earlyPitch)] as const,
        right: [Math.cos(earlyYaw), 0, Math.sin(earlyYaw)] as const,
        up: [0, 1, 0] as const,
        tanHalf: Math.tan((earlyFov * Math.PI) / 360),
      }
      const hiddenSrc = {
        texture: null as unknown as GPUTexture,
        color: null as unknown as GPUTextureView,
        size: [64, 64] as [number, number],
        allocSize: [64, 64] as [number, number],
      }
      const explosionFx = postFx()
      explosionFx.view = warmView
      explosionFx.aspect = 1
      explosionFx.shock = {
        at: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
        radius: 0.2,
        power: 0.35,
      }
      return runHiddenWarmupFrames(device, {
        sceneFormat: gpu.sceneFormat,
        displayFormat: gpu.format,
        width: 64,
        height: 64,
        frames: 2,
        isStopped,
        effects: {
          boost: (ctx) => {
            if (!ctrl.drivingVfx) return false
            const ready = ctrl.drivingVfx.prepare({
              view: warmView,
              target: {
                color: ctx.colorView,
                depth: ctx.depthView,
                size: [ctx.width, ctx.height],
              },
              dt: 0.016,
              worldRate: 1,
              time: 0,
              day: 1,
              rain: 0,
              fog: 0,
              speedKmh: 220,
              exhausts: [{
                pos: [warmView.eye[0] + warmView.forward[0] * 30, warmView.eye[1] + warmView.forward[1] * 30, warmView.eye[2] + warmView.forward[2] * 30],
                dir: [warmView.forward[0], warmView.forward[1], warmView.forward[2]],
                boost: true,
                strength: 0.8,
              }],
            })
            if (!ready) return false
            const pass = ctx.encoder.beginRenderPass({
              label: `warmup-boost-${ctx.frameIndex}`,
              colorAttachments: [{ view: ctx.colorView, loadOp: 'load', storeOp: 'store' }],
            })
            ctrl.drivingVfx.record(pass, false)
            pass.end()
            return true
          },
          tracers: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Pass time=0 so auto-exposure never consumes resetEyeNext or perturbs lastEyeTime on hidden frames (#1610).
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
              [ctx.width, ctx.height],
            )
            return true
          },
          explosions: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            // Exercise glow lastFx (blast shockwave + FX composite) with time=0 so eye adaptation is untouched.
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              0,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              explosionFx,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0,
            )
            return true
          },
          glass: (ctx) => {
            if (typeof march.renderAuxView !== 'function') return false
            // Exercise march-vis + march-shade mirrors/glass pipelines on the hidden 64x64 target without touching main history.
            march.renderAuxView(
              ctx.encoder,
              { color: ctx.colorView, depth: ctx.depthView, size: [ctx.width, ctx.height], format: gpu.sceneFormat },
              warmView,
              SHADOWS | MIRRORS,
              0,
            )
            return true
          },
          rain: (ctx) => {
            hiddenSrc.texture = ctx.colorTex
            hiddenSrc.color = ctx.colorView
            const sharp = activeFeats.fastShade ? 0 : 0.34
            blit(
              ctx.encoder,
              hiddenSrc,
              ctx.displayView,
              sharp,
              0,
              [1, 1],
              0,
              [1, 1, 1],
              0,
              0,
              null,
              ctx.depthView,
              null,
              null,
              1,
              1,
              0,
              0.7,
            )
            return true
          },
        },
      })
    })()
    return hiddenWarmupPromise
  }

  const warmActiveShadersBehindLoader = (opts?: { readonly maxMs?: number; readonly deferMarkReady?: boolean; readonly includeFirst5m?: boolean }): Promise<void> => {
    if (loaderWarmPromise) return loaderWarmPromise
    if (!LOCAL || globalThis.VW_LANDING || stageWorkbench || isStopped() || backgroundWarmStarted || shadersReady || shadersSkipped) {
      return Promise.resolve()
    }
    if (loaderDismissed) {
      // Cover already dismissed early (e.g. fallback timer or arrival hold cap): hand off immediately to background warmup (#1611).
      if (opts?.includeFirst5m) buildSecondarySlices(true)
      startSecondaryWarmup()
      return Promise.resolve()
    }
    if (query.get('shader_warm') === '0') {
      shadersSkipped = true
      return Promise.resolve()
    }
    const paramMsRaw = query.get('shader_warm_ms')
    const paramMs = paramMsRaw !== null ? Number(paramMsRaw) : NaN
    const maxMs = opts?.maxMs !== undefined && Number.isFinite(opts.maxMs)
      ? Math.max(0, opts.maxMs)
      : Number.isFinite(paramMs)
        ? Math.max(0, paramMs)
        : (phone ? 6500 : 4500)
    if (maxMs <= 0) {
      shadersSkipped = true
      return Promise.resolve()
    }

    const slices = buildSecondarySlices(Boolean(opts?.includeFirst5m))
    const total = slices.length
    const deferMarkReady = Boolean(opts?.deferMarkReady)
    if (nextSliceIndex >= total) {
      return (!loaderWarmStopped && !shadersSkipped && !loaderDismissed ? runHiddenWarmup() : Promise.resolve()).then(() => {
        if (!deps.getLost()) markShadersReady(deferMarkReady)
      })
    }

    loaderWarmActive = true
    loaderWarmStopped = false
    shaderPhase = 'loader'
    if (warmStartedAt === 0) warmStartedAt = performance.now()
    loading.shaderProgress?.(compiledSlices, total)

    let settle!: () => void
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const doneNow = (handoff: boolean) => {
      if (settled) return
      settled = true
      if (timer !== null) { clearTimeout(timer); timer = null }
      loaderWarmActive = false
      loaderWarmStopped = true
      if (handoff && nextSliceIndex < total && !deps.getLost()) {
        startSecondaryWarmup()
      }
      settle()
    }

    loaderWarmPromise = new Promise<void>((resolve) => { settle = resolve })

    loading.onSkipShaders?.(() => {
      shadersSkipped = true
      if (settled) return
      doneNow(true)
      // (Held for the arrival/boot-gate, the loader goes when the gate/map finishes: Skip only stops waiting for shaders.)
      if (!heldForArrival && !deferMarkReady) ctrl.finishLoading()
    })

    timer = setTimeout(() => {
      doneNow(true)
    }, maxMs)

    const deadline = performance.now() + maxMs
    loaderLoopPromise = runPacedSlices(slices, {
      startIndex: nextSliceIndex,
      delayMs: phone ? 8 : 0,
      isStopped: () => deps.getLost() || loaderWarmStopped || shadersSkipped || loaderDismissed || performance.now() >= deadline,
      onStep: (idx) => {
        nextSliceIndex = idx + 1
        compiledSlices = Math.min(total, compiledSlices + 1)
        gpuPipelines()?.markWarmStep?.(1)
        if (!loaderWarmStopped && !shadersSkipped && !loaderDismissed) {
          loading.shaderProgress?.(compiledSlices, total)
        }
      },
    }).then(async () => {
      // Run any external `'boot'` / `'first5m'` providers registered on `pipelines` (#1610, #1611).
      if (!deps.getLost() && !loaderWarmStopped && !shadersSkipped && !loaderDismissed && performance.now() < deadline) {
        for (const provider of externalWarmProviders.values()) {
          const phases = provider.phases ?? ['boot', 'first5m']
          if (!phases.includes('boot') && !phases.includes('first5m')) continue
          try { await provider.warm() } catch (e) { console.warn(`shader warmup provider "${provider.id}" failed:`, e) }
        }
      }
      if (nextSliceIndex >= total && !deps.getLost()) {
        if (!loaderWarmStopped && !shadersSkipped && !loaderDismissed) {
          await runHiddenWarmup()
        }
        markShadersReady(deferMarkReady)
        // (Held for the arrival/boot-gate, the loader says "Ready" only once hidden warmup frames & handoff complete.)
        if (!loaderWarmStopped && !shadersSkipped && !loaderDismissed && !heldForArrival && !deferMarkReady) {
          loading.step('shaders')
        }
        doneNow(false)
      } else {
        doneNow(true)
      }
    })

    return loaderWarmPromise
  }

  const setEngineSound = (m: EngineSound) => {
    if (!ENGINE_SOUNDS.includes(m)) return
    ctrl.engineSound = m
    try { save.prefs.setItem('vw.engineSound', m) } catch { /* this visit only */ }
    if (ctrl.soundVoice?.ai) ctrl.soundVoice.ai.simEngines = m === 'sim'
  }

  const startSound = (): Promise<ReturnType<typeof rawHearingFn> | null> => {
    if (!soundEnabled) return Promise.resolve(null)
    if (audioOwner.soundPromise) return audioOwner.soundPromise
    audioOwner.soundPromise = Promise.all([import('../../../../../engine/page/sound/sound.ts'), import('../../../../../engine/page/sound/world.ts')])
      .then(async ([{ sound }, { hearing: rawHearing }]) => {
        const voice = await sound({ vehicleAcoustics, simEngines: ctrl.engineSound === 'sim', audioPrefs })
        voice.setVolume?.(audioPrefs)
        audioOwner.soundVoice = voice
        const silence = () => { voice.silence?.() }
        audioOwner.silenceAudioFn = silence
        deps.setSilenceAudio?.(silence)
        if (deps.getLost()) voice.silence?.()
        const cabinSeal = () => {
          const aliveNow = deps.getPlayHooks()?.alive
          const car = aliveNow?.riding
          if (!aliveNow?.inside || !car?.cabin?.enclosed) return 0
          const glass = aliveNow.damage(car)?.glassCrack
          return glass ? 1 - Math.max(...glass) : 1
        }
        const driveNearby: [number, number, number][] = []
        const driveSnap = {
          at: [0, 0, 0] as readonly [number, number, number],
          yaw: 0,
          kmh: 0,
          nearby: driveNearby,
          carId: 0,
          ambient: false,
        }
        const marinePiers: readonly (readonly [number, number, number])[] = BAY_ON
          ? atmosphereExt.marinePiers.map(([lat, lon]) => {
              const p = place(lat, lon)
              return [p.x, 25, p.z] as const
            })
          : []
        const h = rawHearing(voice, {
          // (Read live: on the arrival the sound starts behind the held loader, before the pillars that probe the room may be up.)
          get acoustics() { return deps.getPillars()?.acoustics ?? null },
          ground: core.ground_at,
          top: core.top_at,
          afoot: () => deps.getPlayHooks()?.me.on === true,
          entered: () => loaderGone && deps.getFirst()?.engaged !== false,
          falls: () => (deps.getLiveWater ? deps.getLiveWater() : ctrl.water)?.landings ?? [],
          piers: () => marinePiers,
          crowd: (at) => {
            const folk = deps.getStreetLife?.()?.people
            if (!folk?.length) return 0
            let n = 0
            for (let i = 0; i < folk.length; i++) {
              const p = folk[i].at
              const dx = p[0] - at[0], dz = p[2] - at[2]
              if (dx * dx + dz * dz <= 450 * 450) n++
            }
            return n
          },
          paving: core.paving_at,
          roadStep: (x, z, y) => core.world_road_step?.(x, z, y, (deps.getLiveMarch ? deps.getLiveMarch() : march).rain) ?? 0,
          rain: () => (deps.getLiveMarch ? deps.getLiveMarch() : march).rain,
          under: () => (deps.getLiveMarch ? deps.getLiveMarch() : march).under,
          flames: deps.getFlames,
          bodies: deps.getBodies,
          hour: () => deps.getHour() ?? 12,
          making: () => (deps.getPlayHooks()?.getWishes().busy ?? 0) > 0,
          kind: core.world_kind,
          axisHit: (sx, sy, sz, axis, step, maxCells) => {
            const fn = core.world_axis_hit
            return fn ? fn(sx, sy, sz, axis, step, maxCells) : -1
          },
          riding: () => !!deps.getPlayHooks()?.alive.riding,
          inside: () => !!deps.getPlayHooks()?.alive.inside,
          cabinSeal,
          person: (id) => id !== 0 && id === deps.getPlayHooks()?.me.id,
          driving: () => {
            const aliveNow = deps.getPlayHooks()?.alive
            const r = aliveNow?.riding
            if (!aliveNow || !r || (r.controls ?? 'drive') !== 'drive') return null
            const w = aliveNow.where(r)
            if (!w) return null
            driveNearby.length = 0
            for (let i = 0; i < aliveNow.things.length; i++) {
              const t = aliveNow.things[i]
              if (t === r || !t.alive) continue
              const tw = aliveNow.where(t)
              if (tw) driveNearby.push(tw.at)
            }
            driveSnap.at = w.at
            driveSnap.yaw = Math.atan2(w.front[0], -w.front[2])
            driveSnap.kmh = aliveNow.telemetry?.kmh ?? 0
            driveSnap.carId = r.id
            driveSnap.ambient = !!r.ambient
            return driveSnap
          },
          seam: () => ({ things: deps.getPlayHooks()!.getMade(), hud: over, input: controls }),
          who: (id) => {
            const playHooks = deps.getPlayHooks()
            const f = playHooks?.getFar()
            if (f && id === f.me) return 'here'
            const o = playHooks?.getOthers()?.where(id)
            if (o) return [o[0], o[1] + 12, o[2]]
            const aliveNow = playHooks?.alive
            const t = aliveNow?.things.find((item) => item.alive && item.ref === id)
            const w = t && aliveNow?.where(t)
            return w ? w.at : null
          },
        }, { music: query.get('music') === '1', query: soundQuery, defaultStation: podiumHost ? 'baydrive' : undefined })
        ctrl.ears = h
        h.radio.setDriving(radioDriving)
        h.radio.onOpenPicker((tab) => openRadioPicker(tab))
        h.radio.subscribe((st) => {
          deps.getFirst()?.syncRadio(st)
          deps.getSyncRadioTriggers()?.(st)
          quickTuner?.syncState(st)
        })
        deps.getFirst()?.syncRadio(h.radio.state)
        deps.getSyncRadioTriggers()?.(h.radio.state)
        quickTuner?.syncState(h.radio.state)
        pwa.bindRadio(h.radio)
        deps.getPillars()?.onSoundReady(h)
        return h
      })
      .catch(() => { audioOwner.soundPromise = null; return null })
    return audioOwner.soundPromise
  }

  let radioDriving = false

  const openRadioPicker = (tab?: ProviderId) => {
    if (!soundEnabled) return
    if (quickTuner?.isOpen()) quickTuner.close({ commit: false, restorePointerLock: false })
    const run = (h: ReturnType<typeof rawHearingFn> | null) => {
      if (!h) return
      const radio = h.radio
      void (radioPickerPromise ??= import('../../../../../engine/page/radio-ui.ts').then(
        ({ createRadioPicker }) => createRadioPicker({ radio, input: controls }),
        (e) => { radioPickerPromise = null; throw e },
      )).then((p) => p.open(tab)).catch(() => {})
    }
    if (ctrl.ears) run(ctrl.ears)
    else void startSound().then(run)
  }

  const quickTuner: QuickRadioTuner | null = deps.existingQuickTuner ?? (soundEnabled && !deps.skipSound ? createQuickRadioTuner({
    input: controls,
    getRadio: () => ctrl.ears?.radio ?? null,
    ensureRadio: async () => (await startSound())?.radio ?? null,
    openFullPicker: (tab) => openRadioPicker(tab),
    isDriving: () => radioDriving,
    mount: () => document.body,
    getPointerLockTarget: () => canvas,
  }) : null)
  if (quickTuner && !deps.existingQuickTuner) controls.setRadio?.(quickTuner.gamepadHooks())

  const nearLevels = farModel.listing && farModel.reach > 0
    ? world.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < farModel.reach * M)
    : world.levels

  const ctrl: PipelinesController = {
    march,
    blit,
    farModel,
    released,
    nearLevels,

    taaPass: initTaa,
    dynShadows: initDynShadows,
    skyLut: initSkyLut,
    volClouds: initVolClouds,
    froxelFog: initFroxelFog,
    giPass: initGi,
    restirPass: initRestir,
    catenaryWires: initCatenaryWires,
    groundTrails: null,
    brickSurface: null,
    windField: null,
    clothBanners: null,
    ambientAir: initAmbientAir,
    drivingVfx: null,
    racingRibbon: null,
    roosterParticles: null,
    shallowWaterWakes: null,
    debrisParticles: null,
    gpuSmokeGrid: null,
    gpuSdfSculpt: null,
    planet: initPlanet,
    skyEggs: null,
    heroRenderer: undefined,
    podiumRefl: null,
    heroMeshMod: null,
    heroVehicleMod: null,
    debris: initDebris,
    smoke: initSmoke,
    water: initWater,
    shade: initShade,
    roadTracks: initRoadTracks,
    falling: initFalling,
    marine: initMarine,
    folk: initFolk,
    staff: initStaff,
    carWheels: initCarWheels,
    ragdolls: null,
    get ears() { return audioOwner.ears },
    set ears(v) { audioOwner.ears = v },
    get soundVoice() { return audioOwner.soundVoice },
    set soundVoice(v) { audioOwner.soundVoice = v },

    heroSurfaceMaskOn: query.get('surfaceMask') !== '0' && bootSpec.heroSurface !== 'basic',
    catenaryEnabled: Boolean(BAY_ON && CATENARY_WIRES_ON),
    catenaryShadowsEnabled: query.get('wire_shadows') !== '0',
    upscaleMode: deps.initialUpscaleMode,
    pendingUpscaleMode: deps.initialUpscaleMode,
    taaEnabled: deps.initialTaaEnabled,
    dynShadowsEnabled: deps.initialDynShadowsEnabled,
    dynShadowsSize: initDynShadows ? bootSpec.dynShadowSize : 0,
    skyLutEnabled: deps.initialSkyLutEnabled,
    volCloudsEnabled: deps.initialVolCloudsEnabled,
    volCloudsMax: [renderMax[0], renderMax[1]],
    froxelFogEnabled: deps.initialFroxelFogEnabled,
    clusterLightsEnabled,
    giOverride: deps.initialGiOverride,
    restirOverride: deps.initialRestirOverride,
    taaNeedsReset: true,
    prevOverlayValid: false,
    giNeedsReset: true,
    giForceFullFrames: 8,
    restirNeedsReset: true,
    volCloudsNeedsReset: true,
    froxelFogNeedsReset: true,
    taaGlowSrc: {
      texture: null as unknown as GPUTexture,
      color: null as unknown as GPUTextureView,
      size: [1, 1],
      allocSize: [1, 1],
      bloomSize: [1, 1],
      bloomAllocSize: [1, 1],
    },

    firstDrawn: false,
    nearPainted: false,
    dissolved: !LOCAL,
    firstPicture,
    nearPicture,
    loaderDone,
    afterLoaderGone,
    afterNearPaint,
    afterDissolve,
    releaseBehindLoader: () => {
      heldForArrival = true
      releaseEarly()
      // (The sound is set up from the release too, behind the held loader, so its set-up does not stall the drops.)
      if (soundEnabled && !globalThis.VW_LANDING) void behind('sound', new Promise<void>((r) => setTimeout(r, 0)).then(() => startSound()))
    },
    get heldForArrival() { return heldForArrival },
    shaders,
    firstPictured: () => { ctrl.firstDrawn = true; firstPicturedResolve?.(); firstPicturedResolve = null },
    nearPictured: () => { nearPicturedResolve?.(); nearPicturedResolve = null },
    finishLoading: () => {
      if (loaderDismissed) return
      loaderDismissed = true
      markLoaderDismissed(device)
      loading.done()
      loaderFinished()
      // If the cover was dismissed early (fallback timer or arrival hold cap) before behind-loader shader warmup
      // ran, build the full `'boot'`+`'first5m'` slice manifest and hand off to paced background warmup (#1611).
      if (LOCAL && !globalThis.VW_LANDING && !stageWorkbench && !getPodiumActive() && !shadersReady && !loaderWarmActive && !backgroundWarmStarted && !isStopped()) {
        buildSecondarySlices(true)
        startSecondaryWarmup()
      }
    },
    markShadersReadyFinal,
    registerWarmupProvider,
    warmActiveShadersBehindLoader,
    runHiddenWarmup,
    markTier2OverlaysExpected,
    setTier2OverlaysWarm,
    markShadersReady,
    startSecondaryWarmup,

    ensureFurniture,
    ensurePlanet,
    ensureSkyEggs,
    ensureCatenaryWires,
    ensureGroundTrails,
    ensureBrickSurface,
    ensureWindField,
    ensureClothBanners,
    ensureAmbientAir,
    ensureDrivingVfx,
    ensureRacingRibbon,
    ensureRoosterParticles,
    ensureShallowWaterWakes,
    ensureDebrisParticles,
    ensureGpuSmokeGrid,
    ensureGpuSdfSculpt,
    ensureSkyLut,
    ensureClusterLights,
    ensureTaa,
    ensureDynShadows,
    ensureGiPass,
    ensureFroxelFog,
    ensureVolClouds,
    ensureVolCloudsSize,
    ensureRestirPass,
    loadHeroRenderer,
    ensurePodiumRefl,
    applyHeroSurfaceMask,
    bindSmokeSolidSampler,
    resetGi,
    resetRestir,
    resetVolumetrics,
    resetTaa,
    pendingOpenings: () => {
      const list: Promise<void>[] = []
      for (const p of [dynShadowsOpening, volCloudsGrowing, froxelFogOpening, giOpening, restirOpening, taaOpening, skyLutOpening, clusterOpening, groundTrailsOpening, brickSurfaceOpening, windFieldOpening, clothBannersOpening, ambientAirOpening]) {
        if (p) list.push(p)
      }
      return list
    },

    soundEnabled,
    get taaFailed() { return taaFailed },
    get loaderDismissed() { return loaderDismissed },
    ENGINE_SOUNDS,
    engineSound: initialEngineSound,
    setEngineSound,
    audio,
    startSound,
    openRadioPicker,
    quickTuner,
    setRadioDriving: (on) => {
      radioDriving = on
      if (quickTuner?.isOpen()) quickTuner.refreshLegends()
    },
    silenceAudio: () => { audioOwner.silenceAudioFn?.() },
    destroy() {
      if (destroyed) return
      destroyed = true
      const fv = furnitureView()
      const sv = sparksView()
      if (fv || sv) {
        setFurnitureView(null, null)
        try { fv?.destroy() } catch { /* ignore */ }
        try { sv?.destroy() } catch { /* ignore */ }
      }
      const safe = (fn?: () => void) => { try { fn?.() } catch { /* device already lost */ } }
      safe(() => march.destroy?.())
      safe(() => blit.destroy())
      safe(() => farModel.destroy?.())
      safe(() => ctrl.taaPass?.destroy()); ctrl.taaPass = null
      safe(() => ctrl.dynShadows?.destroy()); ctrl.dynShadows = null
      safe(() => ctrl.skyLut?.destroy()); ctrl.skyLut = null
      safe(() => ctrl.volClouds?.destroy()); ctrl.volClouds = null
      safe(() => ctrl.froxelFog?.destroy()); ctrl.froxelFog = null
      safe(() => ctrl.giPass?.destroy()); ctrl.giPass = null
      safe(() => ctrl.restirPass?.destroy()); ctrl.restirPass = null
      safe(() => ctrl.catenaryWires?.destroy()); ctrl.catenaryWires = null
      safe(() => ctrl.groundTrails?.destroy()); ctrl.groundTrails = null
      world.onSectorReady = null
      safe(() => ctrl.brickSurface?.destroy()); ctrl.brickSurface = null
      safe(() => ctrl.windField?.destroy()); ctrl.windField = null
      safe(() => ctrl.clothBanners?.destroy()); ctrl.clothBanners = null
      safe(() => ctrl.ambientAir?.destroy()); ctrl.ambientAir = null
      safe(() => ctrl.drivingVfx?.destroy()); ctrl.drivingVfx = null
      safe(() => ctrl.racingRibbon?.destroy()); ctrl.racingRibbon = null
      safe(() => ctrl.roosterParticles?.destroy()); ctrl.roosterParticles = null
      safe(() => ctrl.shallowWaterWakes?.destroy()); ctrl.shallowWaterWakes = null
      safe(() => ctrl.debrisParticles?.destroy()); ctrl.debrisParticles = null
      safe(() => ctrl.gpuSmokeGrid?.destroy()); ctrl.gpuSmokeGrid = null
      safe(() => ctrl.gpuSdfSculpt?.destroy()); ctrl.gpuSdfSculpt = null
      safe(() => ctrl.planet?.destroy?.()); ctrl.planet = null
      safe(() => ctrl.skyEggs?.destroy?.()); ctrl.skyEggs = null
      safe(() => ctrl.heroRenderer?.destroy()); ctrl.heroRenderer = undefined
      safe(() => ctrl.podiumRefl?.destroy()); ctrl.podiumRefl = null
      safe(() => ctrl.debris?.destroy?.()); ctrl.debris = null
      safe(() => ctrl.smoke?.destroy?.()); ctrl.smoke = null
      safe(() => ctrl.water?.destroy?.()); ctrl.water = null
      safe(() => ctrl.shade?.destroy?.()); ctrl.shade = null
      safe(() => ctrl.roadTracks?.destroy?.()); ctrl.roadTracks = null
      safe(() => ctrl.falling?.destroy?.()); ctrl.falling = null
      safe(() => ctrl.marine?.destroy?.()); ctrl.marine = null
      safe(() => ctrl.folk?.destroy?.()); ctrl.folk = null
      safe(() => ctrl.staff?.destroy?.()); ctrl.staff = null
      safe(() => ctrl.carWheels?.destroy?.()); ctrl.carWheels = null
    },
  }

  // Quenched fire's steam comes as dust of kind WATER (#414): it rises from the smoke, not as cubes from the debris.
  if (ctrl.debris && ctrl.smoke) {
    const s = ctrl.smoke
    ctrl.debris.steam = (at, amount) => s.steam(at, amount)
  }
  if (ctrl.smoke) bindSmokeSolidSampler(ctrl.smoke)

  march.setExternalPasses({
    dynShadows: ctrl.dynShadows,
    catenaryWires: ctrl.catenaryWires,
    skyLut: ctrl.skyLut,
    volClouds: ctrl.volClouds,
    gi: ctrl.giPass,
    glow: blit,
    taa: ctrl.taaPass,
    froxelFog: ctrl.froxelFog,
    ...(ctrl.restirPass ? { restir: ctrl.restirPass } : {}),
  })

  if (getPodiumActive()) ensurePodiumRefl()
  else if (eagerAll && !stageWorkbench && !bootFastShade) {
    if (groundTrailsWanted) void ensureGroundTrails()
    if (brickSurfaceWanted) void ensureBrickSurface()
    if (windFieldWanted) void ensureWindField()
    if (clothBannersWanted) void ensureClothBanners()
  }

  // Show the place once its near boxes and skyline are ready. Coarser fallback cells have lower fetch priority.
  const farFromChanged = world.farFrom !== nearLevels.length
  world.farFrom = nearLevels.length
  world.farCovered = (x0, z0, x1, z1) => farModel.covers(x0, z0, x1, z1)
  // The landing's eye stands still (#708): what its view never sees is never made (landing-view.ts).
  const wedge = globalThis.VW_LANDING ? farModel.listing?.wedge : undefined
  if (wedge) world.unseen = (x0, z0, x1, z1) => unseen(wedge, x0, z0, x1, z1)
  if (farFromChanged && !getPodiumActive()) {
    world.setFrustum(null, false)
    applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov)
  }
  // Its folder holds the far model's landing cut and none of its bands: the cut is the far model there on every lens.
  farModel.cutAlone = !!globalThis.VW_LANDING
  farModel.onFallback = (x0, z0, x1, z1) => world.refreshFar(x0, z0, x1, z1)
  loading.step('skyline')

  // Overlapped t=0 batched `Promise.all` prewarm for active-tier `'first5m'` passes (parallel with chunk/car downloads,
  // never prewarming `'studio'`, `'lazy'`, `'idle'`, or higher-tier shaders, #1610).
  if (!stageWorkbench && !globalThis.VW_LANDING && query.get('shader_warm') !== '0') {
    const bootTierNow = deps.getActiveTier()
    const bootFeatsNow = deps.getActiveFeatures()
    const wantGiBoot = bootFeatsNow.gi && !bootFeatsNow.fastShade
    const initUpscaleNow = deps.getUpscaleMode?.() ?? ctrl.upscaleMode
    const first5mTasks: PrewarmTask[] = [
      {
        id: 'march-secondary',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => { march.warmSecondary(); return march.whenWarm() },
      },
      {
        id: 'far-secondary',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => farModel.warmSecondary?.(),
      },
      {
        id: 'glow-first5m',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => Promise.all([
          blit.warmFirst5m?.({ optics: hasCompute && !bootFeatsNow.fastShade && tierAllows(bootTierNow, 'med'), scope: true }),
          blit.warmFx(),
        ]),
      },
      {
        id: 'driving-vfx',
        warmPhase: 'first5m',
        minTier: 'min',
        run: () => ensureDrivingVfx(),
      },
      { id: 'falling', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.falling?.warm?.() },
      { id: 'folk', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.folk?.warm?.() },
      { id: 'car-wheels', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.carWheels?.warm?.() },
      { id: 'under', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.shade?.warm?.() },
      { id: 'road-tracks', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.roadTracks?.warm?.() },
      { id: 'debris', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.debris?.warm?.() },
      { id: 'smoke', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.smoke?.warm?.() },
      { id: 'water', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.water?.warm?.() },
      { id: 'marine', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.marine?.warm?.() },
      { id: 'wand', warmPhase: 'first5m', minTier: 'min', run: () => ctrl.staff?.warm?.() },
    ]
    if (hasCompute) {
      first5mTasks.push(
        { id: 'rooster-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureRoosterParticles() },
        { id: 'debris-particles', warmPhase: 'first5m', minTier: 'min', run: () => ensureDebrisParticles() },
      )
      if (!phone && !bootFeatsNow.fastShade) {
        first5mTasks.push(
          { id: 'gpu-smoke-grid', warmPhase: 'first5m', minTier: 'med', run: () => ensureGpuSmokeGrid() },
          { id: 'shallow-water-wakes', warmPhase: 'first5m', minTier: 'med', run: () => ensureShallowWaterWakes() },
        )
      }
    }
    if (ctrl.skyLutEnabled && !ctrl.skyLut && hasCompute) {
      first5mTasks.push({ id: 'sky-lut', warmPhase: 'first5m', minTier: 'min', run: () => ensureSkyLut() })
    }
    if (ctrl.clusterLightsEnabled && !march.localLights.clustered && hasCompute) {
      first5mTasks.push({ id: 'cluster-lights', warmPhase: 'first5m', minTier: 'min', run: () => ensureClusterLights() })
    }
    if (initUpscaleNow !== 'off' && !ctrl.taaPass && hasCompute && !bootFeatsNow.fastShade) {
      first5mTasks.push({ id: 'taa', warmPhase: 'first5m', minTier: 'med', run: () => ensureTaa(initUpscaleNow) })
    }
    if (ctrl.dynShadowsEnabled && !ctrl.dynShadows && !bootFeatsNow.fastShade) {
      first5mTasks.push({ id: 'dyn-shadows', warmPhase: 'first5m', minTier: 'med', run: () => ensureDynShadows(bootSpec.dynShadowSize) })
    }
    if (ctrl.volCloudsEnabled && !ctrl.volClouds && hasCompute && !bootFeatsNow.fastShade) {
      first5mTasks.push({ id: 'vol-clouds', warmPhase: 'first5m', minTier: 'med', run: () => ensureVolClouds() })
    }
    if (ctrl.froxelFogEnabled && !ctrl.froxelFog && !phone && !bootFeatsNow.fastShade && hasCompute) {
      first5mTasks.push({ id: 'froxel-fog', warmPhase: 'first5m', minTier: 'med', run: () => ensureFroxelFog(bootSpec.froxelDims) })
    }
    if ((ctrl.giOverride ?? (wantGiBoot && (!phone || bootSpec.gi))) && !ctrl.giPass && hasCompute && giParam !== '0') {
      first5mTasks.push({ id: 'gi', warmPhase: 'first5m', minTier: 'high', run: () => ensureGiPass() })
    }
    if ((ctrl.restirOverride ?? (wantGiBoot && budgetTier !== 'xr' && (!phone || bootSpec.restir))) && !ctrl.restirPass && hasCompute && restirParam !== '0') {
      first5mTasks.push({ id: 'restir', warmPhase: 'first5m', minTier: 'high', run: () => ensureRestirPass() })
    }
    if (BAY_ON && FURNITURE_ON && !furnitureView()) {
      first5mTasks.push({ id: 'furniture', warmPhase: 'first5m', minTier: 'min', run: () => ensureFurniture() })
    }
    if (BAY_ON && CATENARY_WIRES_ON && !ctrl.catenaryWires) {
      first5mTasks.push({ id: 'catenary-wires', warmPhase: 'first5m', minTier: 'min', run: () => ensureCatenaryWires() })
    }
    overlappedPrewarmPromise = startOverlappedPrewarm(device, first5mTasks, {
      activeTier: bootTierNow,
      isStopped,
      maxConcurrency: isWebKitUa || deps.recover ? 2 : undefined,
    })
    if (deps.recover) {
      void overlappedPrewarmPromise.finally(() => {
        if (!isStopped()) setPipelineRegistryMode(device, 'play')
      })
    }

    // Soft background `'idle'` queue (drained at most 1 per 200 ms when CPU frame work < 10 ms in `frame-loop.ts`).
    // Each Track C idle task reuses the exact #1600 `qualitySpecFor` predicate so disabled tiers never allocate it.
    const idleTasks: PrewarmTask[] = [
      { id: 'planet', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.planet ? ensurePlanet() : undefined) },
      { id: 'sky-eggs', warmPhase: 'idle', minTier: 'min', run: () => (!ctrl.skyEggs ? ensureSkyEggs() : undefined) },
    ]
    if (!phone) {
      idleTasks.push({ id: 'glow-look', warmPhase: 'idle', minTier: 'med', run: () => blit.warmLook() })
    }
    if (windFieldWanted) {
      idleTasks.push({
        id: 'wind-field',
        warmPhase: 'idle',
        minTier: 'med',
        run: () => (!getPodiumActive() && !ctrl.windField && !deps.getActiveFeatures().fastShade && (query.get('wind') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureWindField() : undefined),
      })
    }
    if (groundTrailsWanted) {
      idleTasks.push({
        id: 'ground-trails',
        warmPhase: 'idle',
        minTier: 'med',
        run: () => (!getPodiumActive() && !ctrl.groundTrails && !deps.getActiveFeatures().fastShade && (query.get('trails') === '1' || qualitySpecFor(deps.getActiveTier(), phone).groundTrails !== 'off') ? ensureGroundTrails() : undefined),
      })
    }
    if (brickSurfaceWanted) {
      idleTasks.push({
        id: 'brick-surface',
        warmPhase: 'idle',
        minTier: 'med',
        run: () => (!getPodiumActive() && !ctrl.brickSurface && !deps.getActiveFeatures().fastShade && (query.get('bricksurf') === '1' || qualitySpecFor(deps.getActiveTier(), phone).brickSurface !== 'off') ? ensureBrickSurface() : undefined),
      })
    }
    if (clothBannersWanted) {
      idleTasks.push({
        id: 'cloth-banners',
        warmPhase: 'idle',
        minTier: 'med',
        run: () => (!getPodiumActive() && !ctrl.clothBanners && !deps.getActiveFeatures().fastShade && (query.get('banners') === '1' || qualitySpecFor(deps.getActiveTier(), phone).windField) ? ensureClothBanners() : undefined),
      })
    }
    if (ambientAirWanted) {
      idleTasks.push({
        id: 'ambient-air',
        warmPhase: 'idle',
        minTier: 'med',
        run: () => (!deps.getActiveFeatures().fastShade && (query.get('ambient_air') === '1' || qualitySpecFor(deps.getActiveTier(), phone).ambientAir) ? (ctrl.ambientAir ? ctrl.ambientAir.warm() : ensureAmbientAir()) : undefined),
      })
    }
    enqueueIdlePrewarm(device, idleTasks, { activeTier: bootTierNow })
  }

  // For non-SF / landing / workbench / podium modes, keep the legacy secondary warmup trigger; playable SF realms
  // run `warmActiveShadersBehindLoader({ includeFirst5m: true, deferMarkReady: true })` under BootGate (#1611).
  if (!LOCAL || globalThis.VW_LANDING || stageWorkbench || getPodiumActive()) {
    void (LOCAL && !stageWorkbench ? afterNearPaint : firstPicture).then(startSecondaryWarmup)
  }
  void afterDissolve.then(() => { ctrl.dissolved = true })
  // (The landing starts it when the radio is asked for, #708: its first view needs none of the city's sound.
  // Playable SF realms initialize audio behind the held loader via `releaseBehindLoader` / BootGate (#1611)
  // so `AudioContext` setup never stalls the first frames after camera handoff; non-SF, workbench and podium
  // keep the legacy `afterLoaderGone` startup.)
  if (soundEnabled && !deps.skipSound && !globalThis.VW_LANDING && (!LOCAL || stageWorkbench || getPodiumActive())) {
    void afterLoaderGone.then(() => { if (!destroyed && !deps.getLost()) void startSound() })
  }

  return ctrl
}
