// Critical Frame-1 GPU pipeline creation, lazy secondary pass loaders, staggered warmup, and deferred sound (#83, #708, #840).
import type { Gpu } from '../../../../../engine/probe/gpu.ts'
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
import { glow, type GlowPass } from '../../../../../engine/page/glow.ts'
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
import { marcher, type Marcher } from '../../../../../engine/page/march.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { qualitySpecFor, type BudgetTier, type QualityFeatures, type QualitySpec, type QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import type { PodiumReflection } from '../../../../../engine/page/podium-refl.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { RadioMediaSource } from '../../../../../engine/page/pwa.ts'
import type { QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { EngineSound } from '../../../../../engine/page/realm-ui.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import { save } from '../../../../../engine/page/save.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { ProviderId, RadioState } from '../../../../../engine/page/sound/radio.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import type { AudioPrefs, AudioPrefsPatch } from '../../../../../engine/page/sound/audio-prefs.ts'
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
  markLoaderDismissed,
  type HiddenWarmupEffect,
  type HiddenWarmupResult,
} from '../../../../../engine/page/pipeline-registry.ts'

import { createDeferredSound } from './deferred-sound.ts'
import { createFirst5mPrewarm } from './pipeline-prewarm.ts'
import { createSecondaryWarmup, type WarmupContext } from './pipeline-warmup.ts'

export { runPacedSlices, secondarySliceDelayMs, type PacedWarmupOptions } from './pipeline-warmup.ts'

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

/**
 * Builds critical Frame-1 WebGPU pipelines, attaches lazy secondary pass loaders,
 * schedules staggered shader warmup after first paint, and defers AudioContext setup.
 */
export async function openPipelines(deps: PipelinesDeps): Promise<PipelinesController> {
  const {
    gpu,
    world,
    core,
    controls,
    over,
    query,
    canvas,
    pwa,
    phone,
    stageWorkbench,
    podiumHost,
    hasCompute,
    budgetTier,
    renderMax,
    initMax,
    halfInitMax,
    envProbeSize,
    bootSpec,
    bootFastShade,
    bootAutotile,
    gtaoAlloc,
    giAlloc,
    sparseVisAlloc,
    splitReflAlloc,
    restirAlloc,
    taaAsked,
    dynShadowsAsked,
    skyLutAsked,
    volCloudsAsked,
    froxelFogAsked,
    eagerAll,
    eagerTaa,
    eagerDynShadows,
    eagerSkyLut,
    eagerVolClouds,
    eagerFroxelFog,
    eagerGi,
    eagerRestir,
    eagerCluster,
    eagerGtao,
    eagerFog,
    eagerSpace,
    eagerNight,
    giParam,
    restirParam,
    farAsked,
    releasedPromise,
    earlyEye,
    earlyYaw,
    earlyPitch,
    earlyFov,
    applyOpeningFrustum,
    getPodiumActive,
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

  const warmupContext: WarmupContext = {
    deps, march, blit, farModel, isStopped,
    wanted: { groundTrailsWanted, brickSurfaceWanted, windFieldWanted, clothBannersWanted, ambientAirWanted },
    ensure: {
      ensureFurniture, ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners,
      ensureAmbientAir, ensureDrivingVfx, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles, ensureGpuSmokeGrid, ensureSkyLut, ensureClusterLights,
      ensureTaa, ensureDynShadows, ensureGiPass, ensureFroxelFog, ensureVolClouds, ensureRestirPass,
    },
  }
  const prewarm = createFirst5mPrewarm(warmupContext, isWebKitUa)
  const { runHiddenWarmup, markTier2OverlaysExpected, setTier2OverlaysWarm } = prewarm
  const warmup = createSecondaryWarmup(warmupContext, runHiddenWarmup)
  const { shaders, markShadersReady, markShadersReadyFinal, registerWarmupProvider, startSecondaryWarmup, warmActiveShadersBehindLoader } = warmup

  const sound = createDeferredSound({ deps, march, atmosphereExt, afterLoaderGone })
  const {
    soundEnabled, ENGINE_SOUNDS, initialEngineSound, setEngineSound, audio, audioOwner, startSound, openRadioPicker,
    quickTuner, setRadioDriving, silenceAudio,
  } = sound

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
      warmup.afterLoaderDismissed()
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
    setRadioDriving,
    silenceAudio,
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

  sound.bind(ctrl)
  warmup.bind(ctrl)
  prewarm.bind(ctrl)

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

  // The batched first-five-minutes prewarm runs beside the chunk and car downloads (pipeline-prewarm.ts).
  prewarm.startBootPrewarm()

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
