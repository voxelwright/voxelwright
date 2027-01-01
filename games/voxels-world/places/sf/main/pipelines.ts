// Critical Frame-1 GPU pipeline creation, lazy secondary pass loaders, staggered warmup, and deferred sound (#83, #708, #840).
import type { Gpu } from '../../../../../engine/probe/gpu.ts'
import { behind } from './behind-loader.ts'
import { BAY, BUDGET, CATENARY_WIRES_ON, FITTINGS_ON, FURNITURE_ON, ON as BAY_ON, TIER, TIER_CODE, TREE_MESH_ON, place, share, type Source } from '../../../../../engine/page/bay.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { furniture, furnitureView, openFurniture, setFurnitureView, sparksView } from '../../../../../engine/page/street-furniture.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { AmbientAir } from '../../../../../engine/page/ambient-air.ts'
import type { DrivingVfxPass } from '../../../../../engine/page/driving-vfx.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { RacingRibbonPass } from '../../../../../engine/page/racing/racing-line.ts'
import type { SpanFog } from '../../../../../engine/page/span-fog.ts'
import type { SpanGlow } from '../../../../../engine/page/span-glow.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import type { EggSky } from '../../../../../engine/page/eggs-sky.ts'
import type { EnvProbeSize } from '../../../../../engine/page/env-probe.ts'
import { far as farOf, type Far } from '../../../../../engine/page/far.ts'
import type { First } from '../../../../../engine/page/first.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import type { Phase6GiController } from '../../../../../engine/page/phase6-gi.ts'
import { glow, type GlowPass } from '../../../../../engine/page/glow.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { BrickSurfacePass } from '../../../../../engine/page/brick-surface.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import type { Hud } from '../../../../../engine/page/hud.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import { loading } from '../../../../../engine/page/loading.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { PlaceManifest } from '../../../../../engine/runtime/place-manifest.ts'
import { readPlaceAtmosphereExt } from '../../../../../engine/runtime/place-loader.ts'
import { marcher, type Marcher } from '../../../../../engine/page/march.ts'
import type { People } from '../../../../../engine/page/people.ts'
import { environmentLimits, parsePhase6GiQuery, phase6GiSpecFor, qualitySpecFor, type BudgetTier, type QualityFeatures, type QualityProfile, type QualitySpec, type QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { PodiumHost } from '../../../../../engine/page/podium.ts'
import type { PodiumReflection } from '../../../../../engine/page/podium-refl.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { RadioMediaSource } from '../../../../../engine/page/pwa.ts'
import type { QuickRadioTuner } from '../../../../../engine/page/radio-tuner.ts'
import type { RagdollLiveController } from '../../../../../engine/page/ragdoll-live.ts'
import type { RestirDIPass, RestirDIOptions } from '../../../../../engine/page/restir.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { ProviderId, RadioState } from '../../../../../engine/page/sound/radio.ts'
import type { Sound } from '../../../../../engine/page/sound/sound.ts'
import type { AudioPrefs, AudioPrefsPatch } from '../../../../../engine/page/sound/audio-prefs.ts'
import type { hearing as rawHearingFn } from '../../../../../engine/page/sound/world.ts'
import type { Space } from '../../../../../engine/page/space.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import type { StreetTrees } from '../../../../../engine/page/street-trees.ts'
import type { StreetTreeView } from '../../../../../engine/page/street-tree-view.ts'
import type { Fittings } from '../../../../../engine/page/fittings.ts'
import type { FittingsView } from '../../../../../engine/page/fittings-view.ts'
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
import { lightOpening } from '../../../../../engine/page/main/atmosphere.ts'
import { M, type Core, type PlayHooks } from '../../../../../engine/page/main/types.ts'
import { fetchStored } from '../../../../../engine/page/stored.ts'
import { carsPackFetch } from '../../../../../engine/page/pack.ts'
import type { ShaderWarmupProvider } from './boot-gate.ts'
import {
  isWebKit,
  markLoaderDismissed,
  type HiddenWarmupEffect,
  type HiddenWarmupResult,
} from '../../../../../engine/page/pipeline-registry.ts'

import { createDeferredSound } from './deferred-sound.ts'
import { buildWithLatestOptions, createLazyPasses, warmSpanOverlays } from './lazy-passes.ts'
import { createLazyOwner, type LazyTrace } from './lazy-owner.ts'
import { createFirst5mPrewarm } from './pipeline-prewarm.ts'
import { createSecondaryWarmup, type WarmupContext } from './pipeline-warmup.ts'

export { runPacedSlices, secondarySliceDelayMs, type PacedWarmupOptions } from './pipeline-warmup.ts'

export interface PipelinesDeps {
  readonly gpu: Gpu
  readonly world: World
  readonly core: Pick<
    Core,
    'memory' | 'ground_at' | 'top_at' | 'paving_at' | 'bay_tree_well' | 'world_road_step' | 'feet_at' | 'edits_room' | 'world_edit' | 'world_kind' | 'world_solid' | 'world_solid_box' | 'world_axis_hit'
  > & { readonly surface4_at?: (x: number, z: number) => number }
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
  /** Boot's tier, features and `?query` resolved once by `qualityProfileFor` (#1664). */
  readonly bootProfile: QualityProfile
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
  /** The live profile (`graphics.activeSpec`) once graphics exists, else boot's. */
  readonly getActiveSpec: () => QualityProfile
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
  readonly coldDrawLabels: readonly string[]
  /** Pipelines made but not yet set on any pass (`pipeline-registry`). */
  readonly undrawnLabels: readonly string[]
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
  phase6Gi: Phase6GiController | null
  restirPass: RestirDIPass | null
  catenaryWires: CatenaryWires | null
  groundTrails: GroundTrails | null
  brickSurface: BrickSurfacePass | null
  windField: WindFieldPass | null
  clothBanners: ClothBanners | null
  streetTrees: StreetTrees | null
  streetTreeView: StreetTreeView | null
  fittings: Fittings | null
  fittingsView: FittingsView | null
  /** The maker that lists surveyed tiles, for the trees and the fittings alike. */
  readonly tileWorker: Worker | null
  ambientAir: AmbientAir | null
  drivingVfx: DrivingVfxPass | null
  racingRibbon: RacingRibbonPass | null
  /** The glow round a lit bridge's lamps (#2325), prewarmed behind the loader (`first5m`) with lazy fallback. */
  spanGlow: SpanGlow | null
  /** The sea's fog in the Golden Gate (#2325), prewarmed behind the loader (`first5m`) on desktop `med`+ with lazy fallback. */
  spanFog: SpanFog | null
  roosterParticles: GpuParticles | null
  shallowWaterWakes: ShallowWaterWakes | null
  debrisParticles: GpuParticles | null
  gpuSmokeGrid: GpuSmokeGrid | null
  gpuSdfSculpt: GpuSdfSculpt | null
  planet: Space | null
  skyEggs: EggSky | null
  podiumRefl: PodiumReflection | null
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
  /** After a tier change: makes that tier's passes and draws every registered one once on hidden targets (#1658). */
  rewarmPasses(covered?: () => boolean): Promise<unknown>
  markTier2OverlaysExpected(): void
  setTier2OverlaysWarm(p: Promise<unknown>): void
  markShadersReady(deferMarkReady?: boolean): void
  startSecondaryWarmup(): void

  ensureFurniture(): Promise<void>
  ensureStreetTrees(): Promise<void>
  ensureFittings(): Promise<void>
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
  ensureSpanGlow(): void
  ensureSpanFog(): void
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
  /** Destroys heavy optional GPU passes turned off by a graphics tier downgrade or setting change (#2509). */
  releaseDisabledPasses(active: { dynShadows: boolean; volClouds: boolean; froxelFog: boolean; gi: boolean; restir: boolean }): number
  ensurePodiumRefl(): void
  updatePhase6Tier(tier: QualityTier): void
  bindSmokeSolidSampler(s: Puffs): void
  resetGi(): void
  resetRestir(): void
  resetVolumetrics(): void
  resetTaa(): void
  pendingOpenings(): Promise<void>[]
  /** Per lazy pass, the setting asked for and the one installed, as of this call (#1684). */
  settingsTrace(): readonly (LazyTrace & { readonly work?: unknown })[]

  readonly soundEnabled: boolean
  readonly taaFailed: boolean
  readonly loaderDismissed: boolean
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
    bootProfile,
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
  const wanted = environmentLimits(query, phone, hasCompute, stageWorkbench)
  const effects = bootProfile.effects
  const upperWindowWanted = query.get('upperparallax') !== '0'
  let marchRef: Marcher | null = null
  const bootMirrors = deps.getActiveFeatures().mirrors && query.get('mirrors') !== '0'
  loading.stageProgress?.('engine', 0, 'Building the city renderer')
  const marchPromise = marcher(device, gpu.sceneFormat, world, false, !!LOCAL?.release && !bootMirrors, renderMax, {
    qualityTier: deps.getActiveTier(),
    envProbeSize,
    fastShade: bootFastShade,
    autotile: bootAutotile,
    gtao: gtaoAlloc,
    gi: giAlloc,
    sparseVis: sparseVisAlloc,
    splitRefl: splitReflAlloc,
    taaMeta: bootProfile.taaMeta,
    deferNonCritical: !eagerAll,
    bootMirrors,
    clusterExpected: deps.initialClusterLightsEnabled && hasCompute,
    restirExpected: restirAlloc && hasCompute,
    podium: getPodiumActive(),
    warmUnderwater: !stageWorkbench && !getPodiumActive(),
    eagerGtao,
    eagerGi,
    eagerRestir,
    eagerNight,
    phone,
    brickSurface: effects.brickSurface !== 'off',
    groundTrails: effects.groundTrails !== 'off',
    foliageShade: effects.windField,
    foliageWarp: effects.foliageWarp,
    upperWindow: upperWindowWanted && (query.get('upperparallax') === '1' || bootSpec.upperWindow),
    layeredAsphalt: effects.roadSurface !== 'basic',
    detailedRain: effects.roadSurface === 'full',
  }).then((m) => {
    marchRef = m
    lightOpening(m, query)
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
  const restirOptions = (maxSize: readonly [number, number], m: Pick<Marcher, 'restirOcclusionWgsl' | 'worldBindGroupLayout'>): RestirDIOptions => ({
    maxSize,
    evalMode: 'scene' as const,
    occlusionWgsl: m.restirOcclusionWgsl,
    occlusionBindGroupLayout: m.worldBindGroupLayout,
    skipPrivateScratch: true,
    samplingProfile: phone ? 'phone' : 'desktop',
  })

  let clusterLightsEnabled = deps.initialClusterLightsEnabled
  // The boot tier at boot; after a lost device, the tier that was in use.
  const openSpec = qualitySpecFor(deps.getActiveTier(), phone)
  // QUARANTINED POST-V1 (#1875): Phase 6 GI is strictly opt-in behind `?gi_phase6=1` and never loads or allocates on v1 paths.
  const phase6Query = parsePhase6GiQuery(query)
  const initPhase6Spec = phase6GiSpecFor(deps.getActiveTier(), phone, phase6Query)
  const phase6ActiveAtBoot = hasCompute && !phone && phase6Query.optedIn && (initPhase6Spec.sharcGi || initPhase6Spec.wavefrontRaySort)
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
            depthHistory: bootProfile.taaMeta,
            prepared: BUDGET.taaPrepared && query.get('tsr') !== 'legacy',
          }))
      : Promise.resolve<TaaPass | null>(null),
    eagerDynShadows && dynShadowsAsked
      ? import('../../../../../engine/page/dynamic-shadows.ts')
          .then(({ createDynamicShadows }) => createDynamicShadows(device, openSpec.dynShadowSize, dynShadowOpts))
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
    // On phones, defer FroxelFog 3D volume allocation until fog/rain/overcast weather actually activates (#255).
    eagerFroxelFog && froxelFogAsked && hasCompute && !phone
      ? import('../../../../../engine/page/froxel-fog.ts')
          .then(({ createFroxelFog }) => createFroxelFog(device, openSpec.froxelDims))
          .catch((e) => { console.warn('froxelFog init failed:', e); return null })
      : Promise.resolve<FroxelFogPass | null>(null),
    eagerGi && giAlloc && hasCompute && !phase6ActiveAtBoot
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
    eagerAll && effects.ambientAir
      ? import('../../../../../engine/page/ambient-air.ts')
          .then(({ createAmbientAir }) => createAmbientAir(device, gpu.sceneFormat, deferPass))
          .catch((e) => { console.warn('ambientAir init failed:', e); return null })
      : Promise.resolve<AmbientAir | null>(null),
    eagerRestir && restirAlloc && hasCompute && !bootFastShade
      ? Promise.all([marchPromise, import('../../../../../engine/page/restir.ts')]).then(([m, { createRestirDI }]) =>
          createRestirDI(device, restirOptions(halfInitMax, m))
            .catch((e) => { console.warn('restir init failed:', e); return null }))
      : Promise.resolve<RestirDIPass | null>(null),
    eagerAll ? Promise.all([marchPromise, import('../../../../../engine/page/crumbs.ts')]).then(([m, { crumbs }]) => crumbs(device, gpu.sceneFormat, { ...deferPass, localLights: m.localLights.buffer })) : Promise.resolve<Crumbs | null>(null),
    eagerAll ? import('../../../../../engine/page/puffs.ts').then(({ puffs }) => puffs(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Puffs | null>(null),
    eagerAll ? import('../../../../../engine/page/water.ts').then(({ flowing }) => flowing(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Flowing | null>(null),
    eagerAll ? Promise.all([marchPromise, import('../../../../../engine/page/under.ts')]).then(([m, { under }]) => under(device, gpu.sceneFormat, { ...deferPass, world: () => ({ globals: m.globals, sunMap: m.sun.all }) })) : Promise.resolve<Under | null>(null),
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

  let furnitureOpening: Promise<void> | null = null
  /** The street's lamps, signs and poles in their true shapes (#1450): the makers leave their cells out, so this opens with the world. */
  const ensureFurniture = (): Promise<void> => {
    if (destroyed || !BAY_ON || !FURNITURE_ON || furnitureView()) return Promise.resolve()
    return (furnitureOpening ??= openFurniture({
      view: async () => (await import('../../../../../engine/page/street-furniture-view.ts')).createFurnitureView(device, gpu.sceneFormat, furniture, { phone }),
      sparks: async () => (await import('../../../../../engine/page/street-sparks.ts')).createSparksView(device, gpu.sceneFormat, furniture),
      cells: () => world.showFurnitureCells(), lost: isStopped,
    }))
  }
  // Asked for now, with the march made and the heavy passes not yet asked for, so that its pipelines are ahead of theirs for a compile slot: its patience counts the wait (#1461).
  void ensureFurniture()

  const treeMeshWanted = !stageWorkbench && !getPodiumActive() && BAY_ON && TREE_MESH_ON
  /** One maker of its own lists the tiles of whichever of these are on, away from the sectors' queues. */
  let tileWorker: Worker | null = null
  const hireTileWorker = () => {
    // Phones reuse an existing `world` sector maker instead of spawning a 6th ~75–85 MiB Wasm core (#2641).
    if (phone || tileWorker || typeof Worker !== 'function') return
    const tier = TIER_CODE === 2 ? 'phone' : TIER_CODE === 1 ? 'tablet' : TIER === 'phone' ? 'desktop' : ''
    const tierQuery = tier ? `&tier=${tier}` : ''
    tileWorker = share(new Worker(new URL(`../../../../../engine/page/worker.ts${BAY}${tierQuery}`, import.meta.url), { type: 'module' }), false)
    tileWorker.onerror = (e) => { e.preventDefault?.() }
  }
  const streetTreesOwner = createLazyOwner<true, { readonly trees: StreetTrees; readonly view: StreetTreeView }>(
    'streetTrees',
    {
      wanted: () => (treeMeshWanted ? true : null),
      installed: () => (ctrl.streetTreeView ? true : null),
      async create() {
        const [{ StreetTrees: StreetTreesCtor }, { createStreetTreeView }] = await Promise.all([
          import('../../../../../engine/page/street-trees.ts'),
          import('../../../../../engine/page/street-tree-view.ts'),
        ])
        const treeTier = phone ? 'phone' : 'desktop'
        const view = await createStreetTreeView(device, gpu.sceneFormat, { tier: treeTier })
        const groundProbe = core.ground_at
          ? {
              groundAt: (x: number, z: number) => core.ground_at(x, z),
              wellAt: core.bay_tree_well,
              surfaceAt: core.surface4_at ? (x: number, z: number) => core.surface4_at!(x, z) / 4 : undefined,
              worldKind: core.world_kind ? (x: number, y: number, z: number) => core.world_kind(x, y, z) : undefined,
            }
          : undefined
        return { trees: new StreetTreesCtor(treeTier, fallenTrees, groundProbe), view }
      },
      install({ trees, view }) {
        ctrl.streetTrees = trees
        ctrl.streetTreeView = view
        hireTileWorker()
      },
      dispose({ view }) {
        view.destroy()
      },
      failed(err) {
        console.warn('streetTreeView lazy init failed:', err)
      },
    },
    () => destroyed,
    deps.getLost,
  )
  /** Surveyed SF street trees, palms, and stems (#2647), enabled by default (`?treeMesh=0` restores voxel crowns for A/B). */
  const ensureStreetTrees = streetTreesOwner.ensure

  const fittingsWanted = !stageWorkbench && !getPodiumActive() && BAY_ON && FITTINGS_ON
  const fittingsOwner = createLazyOwner<true, { readonly fittings: Fittings; readonly view: FittingsView }>(
    'fittings',
    {
      wanted: () => (fittingsWanted ? true : null),
      installed: () => (ctrl.fittingsView ? true : null),
      async create() {
        const [store, { createFittingsView }] = await Promise.all([
          import('../../../../../engine/page/fittings.ts'),
          import('../../../../../engine/page/fittings-view.ts'),
        ])
        const tier = phone ? 'phone' : 'desktop'
        return { view: await createFittingsView(device, gpu.sceneFormat, { tier }), fittings: new store.Fittings(tier) }
      },
      install({ fittings, view }) {
        ctrl.fittings = fittings
        ctrl.fittingsView = view
        hireTileWorker()
      },
      dispose({ view }) {
        view.destroy()
      },
      failed(err) {
        console.warn('fittings lazy init failed:', err)
      },
    },
    () => destroyed,
    deps.getLost,
  )
  /** Awnings, shop signs and ironwork as shapes (#2647), on by default (`?fittings=0` disables for A/B). */
  const ensureFittings = fittingsOwner.ensure

  const resetGi = () => {
    ctrl.giNeedsReset = true
    ctrl.giForceFullFrames = 2
    ctrl.giPass?.reset()
    ctrl.phase6Gi?.reset()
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

  const isWebKitUa = isWebKit()

  const passes = createLazyPasses({
    deps, march, ctrl: () => ctrl, destroyed: () => destroyed,
    wanted,
    wires: Boolean(BAY_ON && CATENARY_WIRES_ON),
    taaPrepared: BUDGET.taaPrepared && query.get('tsr') !== 'legacy',
    isWebKitUa, dynShadowOptions: dynShadowOpts, giOptions,
    restirOptions: (maxSize) => restirOptions(maxSize, march),
    currentHalfSize, resetTaa, resetGi, resetRestir,
  })
  const {
    ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners,
    ensureAmbientAir, ensureDrivingVfx, ensureRacingRibbon, ensureSpanGlow, ensureSpanFog, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles,
    ensureGpuSmokeGrid, ensureGpuSdfSculpt, ensureSkyLut, ensureClusterLights, ensureTaa, ensureDynShadows, ensureFroxelFog,
    ensureVolClouds, ensureVolCloudsSize, ensureGiPass, ensureRestirPass,
  } = passes

  const ensurePodiumRefl = () => {
    if (destroyed || !getPodiumActive() || ctrl.podiumRefl) return
    void import('../../../../../engine/page/podium-refl.ts').then(({ createPodiumReflection }) => {
      if (!destroyed && !ctrl.podiumRefl) ctrl.podiumRefl = createPodiumReflection(gpu, gpu.sceneFormat)
    })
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
    wanted: { ...wanted, treeMeshWanted, fittingsWanted },
    ensure: {
      ensureFurniture, ensureStreetTrees, ensureFittings, ensurePlanet, ensureSkyEggs, ensureCatenaryWires, ensureGroundTrails, ensureBrickSurface, ensureWindField, ensureClothBanners,
      ensureAmbientAir, ensureDrivingVfx, ensureRoosterParticles, ensureShallowWaterWakes, ensureDebrisParticles, ensureGpuSmokeGrid, ensureSkyLut, ensureClusterLights,
      ensureTaa, ensureDynShadows, ensureGiPass, ensureFroxelFog, ensureVolClouds, ensureRestirPass,
    },
  }
  const prewarm = createFirst5mPrewarm(warmupContext, isWebKitUa)
  const { runHiddenWarmup, rewarmPasses, markTier2OverlaysExpected, setTier2OverlaysWarm } = prewarm
  const warmup = createSecondaryWarmup(warmupContext, runHiddenWarmup)
  const { shaders, markShadersReady, markShadersReadyFinal, registerWarmupProvider, startSecondaryWarmup, warmActiveShadersBehindLoader } = warmup

  const sound = createDeferredSound({ deps, march, atmosphereExt, afterLoaderGone })
  const {
    soundEnabled, audio, audioOwner, startSound, openRadioPicker,
    quickTuner, setRadioDriving, silenceAudio,
  } = sound

  const nearLevels = farModel.listing && farModel.reach > 0
    ? world.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < farModel.reach * M)
    : world.levels

  march.restirLodAware = initPhase6Spec.restirLodAware
  const initPhase6Gi = hasCompute && !phone && phase6Query.optedIn
    ? await import('../../../../../engine/page/phase6-gi.ts').then(({ Phase6GiController }) =>
        new Phase6GiController(gpu.device, {
          tier: deps.getActiveTier(),
          phone,
          overrides: phase6Query,
          maxSize: halfInitMax,
          world,
        }))
    : null
  let phase6Loading: Promise<void> | null = null

  let air = initAmbientAir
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
    phase6Gi: initPhase6Gi,
    restirPass: initRestir,
    catenaryWires: initCatenaryWires,
    groundTrails: null,
    brickSurface: null,
    windField: null,
    clothBanners: null,
    streetTrees: null,
    streetTreeView: null,
    fittings: null,
    fittingsView: null,
    get tileWorker() { return tileWorker },
    // A forced air pass can stay resident through a change to fast shading. Hide it from post FX.
    get ambientAir() { return deps.getActiveFeatures().fastShade ? null : air },
    set ambientAir(pass) { air = pass },
    drivingVfx: null,
    racingRibbon: null,
    spanGlow: null,
    spanFog: null,
    roosterParticles: null,
    shallowWaterWakes: null,
    debrisParticles: null,
    gpuSmokeGrid: null,
    gpuSdfSculpt: null,
    planet: initPlanet,
    skyEggs: null,
    podiumRefl: null,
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

    catenaryEnabled: Boolean(BAY_ON && CATENARY_WIRES_ON),
    catenaryShadowsEnabled: query.get('wire_shadows') !== '0',
    upscaleMode: deps.initialUpscaleMode,
    pendingUpscaleMode: deps.initialUpscaleMode,
    taaEnabled: deps.initialTaaEnabled,
    dynShadowsEnabled: deps.initialDynShadowsEnabled,
    dynShadowsSize: initDynShadows ? openSpec.dynShadowSize : 0,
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
      if (soundEnabled) void behind('sound', new Promise<void>((r) => setTimeout(r, 0)).then(() => startSound()))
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
    rewarmPasses,
    markTier2OverlaysExpected,
    setTier2OverlaysWarm,
    markShadersReady,
    startSecondaryWarmup,

    ensureFurniture,
    ensureStreetTrees,
    ensureFittings,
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
    ensureSpanGlow,
    ensureSpanFog,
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
    releaseDisabledPasses(active) {
      if (destroyed) return 0
      const doomed: { destroy(): void }[] = []
      let dropDynShadows = false
      let dropVolClouds = false
      let dropFroxelFog = false
      let dropGi = false
      let dropRestir = false
      if (!active.dynShadows && ctrl.dynShadows) {
        doomed.push(ctrl.dynShadows)
        ctrl.dynShadows = null
        ctrl.dynShadowsSize = 0
        dropDynShadows = true
      }
      if (!active.volClouds && ctrl.volClouds) {
        doomed.push(ctrl.volClouds)
        ctrl.volClouds = null
        dropVolClouds = true
      }
      if (!active.froxelFog && ctrl.froxelFog) {
        doomed.push(ctrl.froxelFog)
        ctrl.froxelFog = null
        dropFroxelFog = true
      }
      if (!active.gi && ctrl.giPass) {
        doomed.push(ctrl.giPass)
        ctrl.giPass = null
        dropGi = true
      }
      if (!active.restir && ctrl.restirPass) {
        doomed.push(ctrl.restirPass)
        ctrl.restirPass = null
        dropRestir = true
      }
      if (!doomed.length) return 0
      march.setExternalPasses({
        ...(dropDynShadows ? { dynShadows: null } : {}),
        ...(dropVolClouds ? { volClouds: null } : {}),
        ...(dropFroxelFog ? { froxelFog: null } : {}),
        ...(dropGi ? { gi: null } : {}),
        ...(dropRestir ? { restir: null } : {}),
      })
      const finish = () => { for (const p of doomed) try { p.destroy() } catch { /* ignore */ } }
      if (typeof device.queue?.onSubmittedWorkDone === 'function') void device.queue.onSubmittedWorkDone().then(finish, finish)
      else finish()
      return doomed.length
    },
    ensurePodiumRefl,
    updatePhase6Tier(tier: QualityTier) {
      if (destroyed) return
      const nextSpec = phase6GiSpecFor(tier, phone, phase6Query)
      march.restirLodAware = nextSpec.restirLodAware
      if (!hasCompute || phone || !phase6Query.optedIn) return
      if (ctrl.phase6Gi) {
        ctrl.phase6Gi.setTier(tier, phone, phase6Query)
        march.setExternalPasses({ phase6Gi: ctrl.phase6Gi })
      } else if (!phase6Loading && (nextSpec.sharcGi || nextSpec.wavefrontRaySort)) {
        phase6Loading = import('../../../../../engine/page/phase6-gi.ts').then(({ Phase6GiController }) => {
          if (destroyed || ctrl.phase6Gi) return
          const liveTier = deps.getActiveTier()
          const liveSpec = phase6GiSpecFor(liveTier, phone, phase6Query)
          if (!liveSpec.sharcGi && !liveSpec.wavefrontRaySort) return
          ctrl.phase6Gi = new Phase6GiController(gpu.device, {
            tier: liveTier,
            phone,
            overrides: phase6Query,
            maxSize: halfInitMax,
            world,
          })
          march.setExternalPasses({ phase6Gi: ctrl.phase6Gi })
        }).finally(() => { phase6Loading = null })
      }
    },
    bindSmokeSolidSampler,
    resetGi,
    resetRestir,
    resetVolumetrics,
    resetTaa,
    pendingOpenings() {
      // After boot the scene retries missing desktop passes. Phone profiling passes and
      // ambient air have no frame-time loader, so include them in live settings changes.
      if (shaders.ready && !getPodiumActive() && !stageWorkbench) {
        if (phone && wanted.groundTrailsWanted) void ensureGroundTrails()
        if (phone && wanted.brickSurfaceWanted) void ensureBrickSurface()
        if (phone && wanted.windFieldWanted) void ensureWindField()
        if (wanted.ambientAirWanted) void ensureAmbientAir()
        if (BAY_ON && hasCompute && !phone && deps.getActiveTier() !== 'min' && !ctrl.spanFog) void ensureSpanFog()
      }
      return passes.pendingOpenings()
    },
    settingsTrace() {
      // Only sampled by the console. Compare counters across frames: an installed pass can be idle.
      const work: Record<string, unknown> = {
        windField: ctrl.windField?.stats(), groundTrails: ctrl.groundTrails?.stats(),
        brickSurface: ctrl.brickSurface?.stats(), clothBanners: ctrl.clothBanners?.stats(),
        ambientAir: air?.stats(), restir: ctrl.restirPass?.stats(),
      }
      return passes.trace().map((t) => ({
        ...t, installed: t.name === 'ambientAir' && air ? true : t.installed, work: work[t.name],
      }))
    },

    soundEnabled,
    get taaFailed() { return passes.taaFailed() },
    get loaderDismissed() { return loaderDismissed },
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
      safe(() => ctrl.phase6Gi?.destroy()); ctrl.phase6Gi = null
      safe(() => ctrl.restirPass?.destroy()); ctrl.restirPass = null
      safe(() => ctrl.catenaryWires?.destroy()); ctrl.catenaryWires = null
      safe(() => ctrl.groundTrails?.destroy()); ctrl.groundTrails = null
      world.onSectorReady = null
      world.onCoarseSectorReady = null
      safe(() => ctrl.brickSurface?.destroy()); ctrl.brickSurface = null
      safe(() => ctrl.windField?.destroy()); ctrl.windField = null
      safe(() => ctrl.clothBanners?.destroy()); ctrl.clothBanners = null
      safe(() => ctrl.streetTreeView?.destroy()); ctrl.streetTreeView = null
      ctrl.streetTrees = null
      fallenTrees.heard = null
      fallenTrees.asCells()
      safe(() => ctrl.fittingsView?.destroy()); ctrl.fittingsView = null
      ctrl.fittings = null
      if (tileWorker) { safe(() => tileWorker!.terminate()); tileWorker = null }
      safe(() => air?.destroy()); air = null
      safe(() => ctrl.drivingVfx?.destroy()); ctrl.drivingVfx = null
      safe(() => ctrl.racingRibbon?.destroy()); ctrl.racingRibbon = null
      safe(() => ctrl.spanGlow?.destroy()); ctrl.spanGlow = null
      safe(() => ctrl.spanFog?.destroy()); ctrl.spanFog = null
      safe(() => ctrl.roosterParticles?.destroy()); ctrl.roosterParticles = null
      safe(() => ctrl.shallowWaterWakes?.destroy()); ctrl.shallowWaterWakes = null
      safe(() => ctrl.debrisParticles?.destroy()); ctrl.debrisParticles = null
      safe(() => ctrl.gpuSmokeGrid?.destroy()); ctrl.gpuSmokeGrid = null
      safe(() => ctrl.gpuSdfSculpt?.destroy()); ctrl.gpuSdfSculpt = null
      safe(() => ctrl.planet?.destroy?.()); ctrl.planet = null
      safe(() => ctrl.skyEggs?.destroy?.()); ctrl.skyEggs = null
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

  world.onSectorReady = (sx, sy, sz, editBox) => {
    ctrl.brickSurface?.notifySectorReady(sx, sy, sz, editBox)
    march.notifySectorReady?.(editBox)
  }
  world.onCoarseSectorReady = (lv) => {
    if (lv === 2) march.notifySectorReady?.(null)
  }

  march.setExternalPasses({
    dynShadows: ctrl.dynShadows,
    catenaryWires: ctrl.catenaryWires,
    skyLut: ctrl.skyLut,
    volClouds: ctrl.volClouds,
    gi: ctrl.giPass,
    ...(ctrl.phase6Gi ? { phase6Gi: ctrl.phase6Gi } : {}),
    glow: blit,
    taa: ctrl.taaPass,
    froxelFog: ctrl.froxelFog,
    ...(ctrl.restirPass ? { restir: ctrl.restirPass } : {}),
  })

  if (getPodiumActive()) ensurePodiumRefl()
  else if (eagerAll && !stageWorkbench && !bootFastShade) {
    if (wanted.groundTrailsWanted) void ensureGroundTrails()
    if (wanted.brickSurfaceWanted) void ensureBrickSurface()
    if (wanted.windFieldWanted) void ensureWindField()
    if (wanted.clothBannersWanted) void ensureClothBanners()
  }

  // Show the place once its near boxes and skyline are ready. Coarser fallback cells have lower fetch priority.
  const farFromChanged = world.farFrom !== nearLevels.length
  world.farFrom = nearLevels.length
  world.farReachCells = farModel.listing && farModel.reach > 0 ? farModel.reach * M : 0
  world.farCovered = (x0, z0, x1, z1) => farModel.covers(x0, z0, x1, z1)
  if (farFromChanged && !getPodiumActive()) {
    world.setFrustum(null, false)
    applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov)
  }
  farModel.onFallback = (x0, z0, x1, z1) => world.refreshFar(x0, z0, x1, z1)
  loading.step('skyline')

  // The batched first-five-minutes prewarm runs beside the chunk and car downloads (pipeline-prewarm.ts).
  prewarm.startBootPrewarm()
  // Overlap bridge lamp glow and Gate fog `first5m` compiles with boot downloads, and await them in Stage 3
  // before `runHiddenWarmup` / `markLoaderDismissed` so dusk/night or fog never triggers late compiles (#2646).
  const warmSpans = () => warmSpanOverlays({
    bayOn: BAY_ON,
    stageWorkbench,
    podiumActive: getPodiumActive(),
    hasCompute,
    phone,
    tier: deps.getActiveTier(),
    shaderWarmEnabled: query.get('shader_warm') !== '0',
    ensureSpanGlow,
    ensureSpanFog,
  })
  registerWarmupProvider({
    id: 'span-overlays',
    phases: ['first5m'],
    warm: warmSpans,
  })
  void warmSpans()

  // For non-SF / workbench / podium modes, keep the legacy secondary warmup trigger; playable SF realms
  // run `warmActiveShadersBehindLoader({ includeFirst5m: true, deferMarkReady: true })` under BootGate (#1611).
  if (!LOCAL || stageWorkbench || getPodiumActive()) {
    void (LOCAL && !stageWorkbench ? afterNearPaint : firstPicture).then(startSecondaryWarmup)
  }
  void afterDissolve.then(() => { ctrl.dissolved = true })
  // (Playable SF realms initialize audio behind the held loader via `releaseBehindLoader` / BootGate (#1611)
  // so `AudioContext` setup never stalls the first frames after camera handoff; non-SF, workbench and podium
  // keep the legacy `afterLoaderGone` startup.)
  if (soundEnabled && !deps.skipSound && (!LOCAL || stageWorkbench || getPodiumActive())) {
    void afterLoaderGone.then(() => { if (!destroyed && !deps.getLost()) void startSound() })
  }

  return ctrl
}
