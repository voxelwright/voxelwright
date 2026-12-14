// What the scene pass is given, what it hands back and the reusable parameter blocks it fills (frame-scene.ts draws it).
import type { Gpu, Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { AvbdRubble } from '../../../../../engine/page/avbd-rubble.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { DynamicShadows } from '../../../../../engine/page/dynamic-shadows.ts'
import type { EggSky } from '../../../../../engine/page/eggs-sky.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { CarPlayFeature } from '../../../../../engine/page/features/carplay.ts'
import type { Fog } from '../../../../../engine/page/fog.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { VoxelGIPass } from '../../../../../engine/page/gi.ts'
import type { Grass } from '../../../../../engine/page/grass.ts'
import type { GroundTrails } from '../../../../../engine/page/ground-trails.ts'
import type { BrickSurfacePass } from '../../../../../engine/page/brick-surface.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { HeroRenderer } from '../../../../../engine/page/hero-mesh.ts'
import type { HeroPosed } from '../../../../../engine/page/hero-vehicle.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import type { Marcher, MarcherDrawExtra, OverlayTemporal, View } from '../../../../../engine/page/march.ts'
import type { People, Person } from '../../../../../engine/page/people.ts'
import type { BudgetTier, QualityFeatures, QualitySpec } from '../../../../../engine/page/perf-mode.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { PillarsLoop } from '../../../../../engine/page/pillars-loop.ts'
import type { Pose } from '../../../../../engine/page/realms.ts'
import type { QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { RestirDIPass } from '../../../../../engine/page/restir.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from '../../../../../engine/page/shader-probe.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { Space } from '../../../../../engine/page/space.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { VolumetricClouds, VolumetricCloudsParams } from '../../../../../engine/page/volumetric-clouds.ts'
import type { Flowing, ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { ShownLight } from '../../../../../engine/page/main/atmosphere.ts'
import type { PlayHooks } from '../../../../../engine/page/main/types.ts'

export interface PendingShaderProbe {
  readonly uvs: readonly (readonly [number, number])[]
  readonly resolve: (v: ShaderProbeBreakdown[]) => void
  readonly reject: (e: unknown) => void
}

export interface ActiveShaderProbe {
  uvs: readonly (readonly [number, number])[]
  scissor: [number, number, number, number]
  resolve: (v: ShaderProbeBreakdown[]) => void
  reject: (e: unknown) => void
}

export interface SceneOverlayPasses {
  passes: number
  merged: number
  mask: number
}

export interface SceneRendererDeps {
  readonly query?: URLSearchParams
  readonly gpu: Pick<Gpu, 'sceneFormat'>
  readonly canvas: Pick<HTMLCanvasElement, 'width'>
  readonly world: World
  readonly march: Marcher
  readonly farModel: Pick<Far, 'draw' | 'depth' | 'portalMask'>
  readonly pose: Pick<Pose, 'x' | 'y' | 'z'>
  readonly shown: ShownLight
  readonly bayDawn?: () => boolean
  readonly seen: { readonly first: number }
  readonly off: ReadonlySet<string>
  readonly started: number
  readonly phone: boolean
  readonly eagerAll: boolean
  readonly spaceY: number
  readonly clock: { readonly set: GPUQuerySet } | null
  readonly overlayPasses: SceneOverlayPasses
  readonly folkSeen: Map<number, Person>
  readonly carplay: Pick<CarPlayFeature, 'unit'>
  readonly shedding: (step: QualityStep) => boolean
  readonly updateLocalLights: (v: View, phases: number) => void
  readonly ensurePlanet: () => void
  readonly ensureFroxelFog: () => void
  readonly ensureVolCloudsSize: (needW: number, needH: number) => void
  readonly resetTaa: () => void
  readonly getPendingShaderProbe: () => PendingShaderProbe | null
  readonly clearPendingShaderProbe: () => void
  readonly getLost: () => boolean
  readonly getActiveFeatures: () => QualityFeatures
  readonly getActiveSpec?: () => QualitySpec
  readonly getBudgetTier: () => BudgetTier
  readonly getUpscaleMode: () => UpscaleMode
  readonly getTaaEnabled: () => boolean
  readonly getTaaPass: () => TaaPass | null
  readonly getClusterLightsEnabled: () => boolean
  readonly getDynShadowsEnabled: () => boolean
  readonly getDynShadows: () => DynamicShadows | null
  readonly getSkyLutEnabled: () => boolean
  readonly getSkyLut: () => SkyLut | null
  readonly getVolCloudsEnabled: () => boolean
  readonly getVolClouds: () => VolumetricClouds | null
  readonly getVolCloudsMax: () => readonly [number, number]
  readonly getFroxelFogEnabled: () => boolean
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly getGiOverride: () => boolean | null
  readonly getGiPass: () => VoxelGIPass | null
  readonly getRestirOverride: () => boolean | null
  readonly getRestirPass: () => RestirDIPass | null
  readonly getCatenaryWires: () => CatenaryWires | null
  readonly getCatenaryEnabled: () => boolean
  readonly getCatenaryShadowsEnabled: () => boolean
  readonly getLampPhaseOverride: () => number | null
  readonly getFlames: () => Float32Array
  readonly getPlanet: () => Space | null
  readonly getSkyEggs: () => EggSky | null
  readonly getMarine: () => Fog | null
  readonly getWater: () => Flowing | null
  readonly getRubble: () => AvbdRubble | null
  readonly getGrass: () => Grass | null
  readonly getGroundTrails?: () => GroundTrails | null
  readonly ensureGroundTrails?: () => void
  readonly getBrickSurface?: () => BrickSurfacePass | null
  readonly ensureBrickSurface?: () => void
  readonly getWindField?: () => WindFieldPass | null
  readonly ensureWindField?: () => void
  readonly getClothBanners?: () => ClothBanners | null
  readonly ensureClothBanners?: () => void
  readonly getShallowWaterWakes?: () => ShallowWaterWakes | null
  readonly ensureShallowWaterWakes?: () => Promise<void> | void
  readonly getFolk: () => People | null
  readonly getFalling: () => Pieces | null
  readonly getHeroRenderer: () => HeroRenderer | undefined
  readonly getShaderProbeGpu: () => ShaderProbeGpu | null
  readonly getPortalDraw: () => ((encoder: GPUCommandEncoder, to: Offscreen, v: View, time: number, timing?: GPURenderPassTimestampWrites, velocity?: GPUTextureView | null) => boolean) | null
  readonly getPillars: () => PillarsLoop | null
  readonly getPlayHooks: () => PlayHooks | null
}

export interface ScenePassInput {
  encoder: GPUCommandEncoder
  to: Offscreen
  v: View
  extView: View
  flags: number
  dt: number
  now: number
  worldRate: number
  indoors: boolean
  podiumActive: boolean
  cameraCut: boolean
  timed: boolean
  timedPhase: number
  timedBase: boolean
  timedPace: boolean
  streetMeshCars?: readonly HeroPosed[]
  resetInProgress?: boolean
}

export interface ScenePassOut {
  inSpace: boolean
  upscaleActive: boolean
  taaActive: boolean
  taaReset: boolean
  jitter: readonly [number, number]
  overlayTemporal: OverlayTemporal
  activeProbe: ActiveShaderProbe | null
  seconds: number
  aspect: number
  isDebugOrPlain: boolean
  fogLvl: number
  overcast: number
  physSun: readonly [number, number, number]
  twilight: number
  dayFade: number
  goldenHaze: number
  podiumDarkroom: boolean
  skyLutActive: boolean
  /** The march drew voxel GI this frame; true on the early paths, so a car there keeps today's night fill (#1117 round 5). */
  giActive: boolean
  skyExposure: number
  froxelFogActive: boolean
  lampPhases: number
  aerialStrength: number
  drawPeople: boolean
  catenaryWanted: boolean
  studioDarkBackdrop: boolean
  clusterRan: boolean
  dynShadowRan: boolean
  volCloudsRan: boolean
  gtaoRan: boolean
  giRan: boolean
  restirRan: boolean
  contactShadowsActive: boolean
  windowed: boolean
  readonly heroPieces: readonly Piece[]
}

export interface SceneRenderer {
  taaFrame: number
  taaNeedsReset: boolean
  taaWasActive: boolean
  prevOverlayValid: boolean
  prevOverlayAspect: number
  readonly prevOverlayView: View
  lastClusterActive: boolean
  lastDynShadowActive: boolean
  lastSkyLutActive: boolean
  lastVolCloudsActive: boolean
  lastFroxelFogActive: boolean
  lastGiActive: boolean
  lastRestirActive: boolean
  lastCatenaryActive: boolean
  lastCatenaryShadowActive: boolean
  clusterHadLights: boolean
  volCloudsNeedsReset: boolean
  froxelFogNeedsReset: boolean
  giNeedsReset: boolean
  giSvgfReset: boolean
  giForceFullFrames: number
  restirNeedsReset: boolean
  restirFrame: number
  grassNeedsRefresh: boolean
  lastWireRev: number
  lastWireX: number
  lastWireZ: number
  giMs: number
  giCascadeMs: number
  giTraceMs: number
  giSvgfMs: number
  readonly out: ScenePassOut
  bumpGiForceFull(): void
  recordPrevOverlayView(v: View, aspect: number): void
  renderScenePass(input: ScenePassInput): ScenePassOut
}

export interface MutableSkyLutParams {
  sunDir: readonly [number, number, number]
  rayleighScattering: [number, number, number]
  horizonWhiten: number
  horizonWarm: number
  haze: number
  cameraAltitudeKm: number
  cameraForward: readonly [number, number, number]
  cameraRight: readonly [number, number, number]
  cameraUp: readonly [number, number, number]
  cameraTanHalfFovY: number
  cameraAspect: number
}

export interface MutableVolCloudsParams {
  renderSize: readonly [number, number]
  cameraPosKm: readonly [number, number, number]
  cameraForward: readonly [number, number, number]
  cameraRight: readonly [number, number, number]
  cameraUp: readonly [number, number, number]
  tanHalfFovY: number
  aspect: number
  sunDir: readonly [number, number, number]
  sunColor: readonly [number, number, number]
  applySunTransmittance: boolean
  ambientSky: readonly [number, number, number]
  ambientGround: readonly [number, number, number]
  silverLiningG: number
  coverage: number
  densityScale: number
  cloudType: number
  detailErosion: number
  time: number
  strength: number
  reset: boolean
  timestampWrites: VolumetricCloudsParams['timestampWrites']
}

export interface MutableMarchExtra {
  dt: number
  podiumActive: boolean
  waterCausticsPool: MarcherDrawExtra['waterCausticsPool']
  jitter: readonly [number, number]
  resetHistory: boolean
  gtaoFrame: number
  gtaoTiming: MarcherDrawExtra['gtaoTiming']
  skyLutBlend: number
  skySunDir: readonly [number, number, number]
  skyExposure: number
  visibleSkyGain: number
  reflectedSkyGain: number
  reflectedSkyWhiten: number
  bayWaterStyle: number
  foliageClean: number
  skyShExposure: number
  aerialExposure: number
  skyOvercast: number
  aerialStrength: number
  camAltKm: number
  dayFade: number
  volCloudsActive: boolean
  dynShadowActive: boolean
  clusterActive: boolean
  skipLocalLights: boolean
  froxelFogActive: boolean
  giActive: boolean
  giReset: boolean
  giSvgfReset: boolean
  giForceFull: boolean
  giAmortizeStride: number
  giFlames: Float32Array
  giTiming: MarcherDrawExtra['giTiming']
  restirActive: boolean
  restirReset: boolean
  restirFrame: number
  restirDt: number
}
