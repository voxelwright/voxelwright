import type { Offscreen } from '../../probe/gpu.ts'
import type { AmbientAir } from '../ambient-air.ts'
import type { DrivingVfxPass } from '../driving-vfx.ts'
import type { GpuParticles } from '../gpu-particles.ts'
import type { GpuSdfSculpt } from '../sdf-sculpt.ts'
import type { GpuSmokeGrid } from '../smoke-grid.ts'
import type { VolumetricClouds } from '../volumetric-clouds.ts'
import type { ShallowWaterWakes } from '../water.ts'
import type { World } from '../world.ts'
import type { RacingRibbonPass } from '../racing/racing-line.ts'
import type { QualitySpec, QualityTier } from '../perf-mode.ts'
import type { CarPlay } from '../carplay.ts'
import type { CatenaryWires } from '../catenary-wires.ts'
import type { ClothBanners } from '../cloth-banners.ts'
import type { WindFieldPass } from '../wind-field.ts'
import type { CombatTools } from '../combat-tools.ts'
import type { Crumbs } from '../crumbs.ts'
import type { Far } from '../far.ts'
import type { RacingFeature } from '../features/racing.ts'
import type { FroxelFogPass } from '../froxel-fog.ts'
import type { HeroFrame, HeroRenderer } from '../hero-mesh.ts'
import type { InteriorSystem } from '../interiors.ts'
import type { Marcher, OverlayTemporal, View } from '../march.ts'
import type { Neighborhood } from '../neighborhood.ts'
import type { SourceDisplayPass } from '../oracle-glb.ts'
import type { People } from '../people.ts'
import type { Pieces } from '../pieces.ts'
import type { Passes } from '../plugins.ts'
import type { PodiumReflection } from '../podium-refl.ts'
import type { Puffs } from '../puffs.ts'
import type { RenderGraph } from '../render-graph.ts'
import type { QualityStep } from '../res-governor.ts'
import type { ShaderProbeGpu } from '../shader-probe.ts'
import type { SkyLut } from '../sky-lut.ts'
import type { StreetMeshCar } from '../street-mesh.ts'
import type { TaaPass } from '../taa.ts'
import type { UpscaleMode } from '../taa-config.ts'
import type { Tracks } from '../tracks.ts'
import type { Under } from '../under.ts'
import type { WalkInManager } from '../walkin-interiors.ts'
import type { Wand } from '../wand.ts'
import type { Wheels } from '../wheels.ts'
import type { PlayHooks } from './types.ts'

/** Last frame's merged TBDR overlay render pass stats (#165): `passes` (0 or 1), `merged` sub-passes recorded into it, and active stage names. */
export interface OverlayPasses {
  passes: number
  merged: number
  mask: number
  readonly stages: string[]
  /** The last main frame's cars and pieces, counted (#957): what the fixed part of a frame is made of. */
  readonly census: OverlayCensus
}

export interface OverlayCensus {
  /** Sleeping street cars posed as meshes, and awake cars' hero meshes. */
  streetCars: number
  heroCars: number
  /** Hero-mesh instances left after the frustum cull (sub-meshes count apart), and those drawn with see-through glass. */
  heroInstances: number
  heroGlassy: number
  /** Hero-mesh car bodies drawn with their coarse far skin (LOD1), and with the full one. */
  heroLod1: number
  heroLod0: number
  /** Hero-mesh draw calls and triangles in the main picture, every pass (opaque, glass, aux). */
  heroCalls: number
  heroTriangles: number
  /** Fine-voxel pieces alive, in view, and their faces (each face one instanced quad). */
  pieces: number
  piecesVisible: number
  pieceFaces: number
}

export interface OverlayTimestampClock {
  readonly set: GPUQuerySet
}

export interface OverlayProbeTarget {
  readonly scissor: readonly [number, number, number, number]
}

export interface OverlayFrameInput {
  readonly encoder: GPUCommandEncoder
  readonly to: Offscreen
  readonly view: View
  readonly overlayTemporal: OverlayTemporal
  readonly seconds: number
  readonly dt: number
  readonly worldRate?: number
  readonly qualityTier?: QualityTier
  readonly qualitySpec?: QualitySpec
  readonly groundY?: number
  readonly groundSlope?: number
  readonly aspect: number
  readonly flags: number
  readonly indoors: boolean
  readonly podiumActive: boolean
  readonly podiumDarkroom: boolean
  readonly studioDarkBackdrop: boolean
  readonly isDebugOrPlain: boolean
  readonly cameraCut: boolean
  readonly taaActive: boolean
  /** True only when a downstream pass (stylized look theme or DoF) reads overlay `surfaceAux` texels (#957). */
  readonly overlayAuxNeeded?: boolean
  readonly taaReset: boolean
  readonly upscaleActive: boolean
  readonly upscaleMode: UpscaleMode
  /** Frame pixel jitter `[jx, jy]` in render-resolution pixels (`[-0.5, 0.5]`, not NDC jitter). */
  readonly jitter: readonly [number, number]
  readonly fogLvl: number
  readonly overcast: number
  readonly goldenHaze: number
  readonly twilight: number
  readonly dayFade: number
  readonly physSun: readonly [number, number, number]
  readonly skyLutActive: boolean
  /** The frame draws voxel GI (the mesh car's Style C night fill follows it, #1117 round 5). */
  readonly giActive: boolean
  /** Decoupled diffuse sky SH / hero IBL exposure (`skyShExposure`, #1042); equals `skyExposure` by default. */
  readonly skyExposure: number
  readonly aerialStrength: number
  readonly shownDirect: number
  readonly shownLow: number
  readonly lampPhases: number
  readonly drawPeople: boolean
  readonly catenaryWanted: boolean
  readonly froxelFogActive: boolean
  /** Enables screen-space micro contact shadows over unified scene depth (disabled on Mobile / Low preset, #1557). */
  readonly contactShadowsActive?: boolean
  readonly timedBase: boolean
  readonly timedPace: boolean
  readonly streetMeshCars: readonly StreetMeshCar[]
  readonly activeProbe: OverlayProbeTarget | null
}

export interface OverlayDrawResult {
  heroFrame: HeroFrame | undefined
  /** Reflected podium hero frame recorded into the main encoder via ring/dynamic offsets; call `submitted()` after main `queue.submit()` (#1495). */
  reflectedHeroFrame?: HeroFrame | undefined
  drewPieces: boolean
  lastCatenaryActive: boolean
  froxelFogRan: boolean
  deferredFroxelSkyWeight: number | null
}

export interface OverlayRendererDeps {
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly renderGraph?: RenderGraph | undefined
  readonly canvas: Pick<HTMLCanvasElement, 'width' | 'height'>
  readonly phone: boolean
  readonly query: Pick<URLSearchParams, 'get'>
  readonly heroGlassMax?: number
  readonly off: ReadonlySet<string>
  readonly march: Marcher
  readonly farModel: Pick<Far, 'depth'>
  readonly billowsAsked: boolean
  readonly podiumHost: boolean
  readonly pluginDraws: Pick<Passes, 'draw'>
  readonly getHeroRenderer: () => HeroRenderer | undefined
  readonly getHeroVehicleMod: () => typeof import('../hero-vehicle.ts') | null
  readonly getSourceDisplay?: () => SourceDisplayPass | null
  readonly getStreetMeshOn: () => boolean
  readonly getFalling: () => Pieces | null
  readonly getCarWheels: () => Wheels | null
  readonly getShade: () => Under | null
  readonly getRoadTracks: () => Tracks | null
  readonly getFolk: () => People | null
  readonly getDebris: () => Crumbs | null
  readonly getSmoke: () => Puffs | null
  readonly getAmbientAir?: () => AmbientAir | null
  readonly getDrivingVfx?: () => DrivingVfxPass | null
  readonly ensureDrivingVfx?: () => void
  readonly getRacingRibbon?: () => RacingRibbonPass | null
  readonly ensureRacingRibbon?: () => void
  readonly getRoosterParticles?: () => GpuParticles | null
  readonly getShallowWaterWakes?: () => ShallowWaterWakes | null
  readonly ensureShallowWaterWakes?: () => Promise<void> | void
  readonly getDebrisParticles?: () => GpuParticles | null
  readonly getGpuSmokeGrid?: () => GpuSmokeGrid | null
  readonly getGpuSdfSculpt?: () => GpuSdfSculpt | null
  readonly getVolClouds?: () => VolumetricClouds | null
  readonly getWorld?: () => World | null
  readonly groundAtM?: (xM: number, zM: number) => number | null
  readonly getCombat: () => CombatTools | null
  readonly getStaff: () => Wand | null
  readonly getPodiumRefl: () => PodiumReflection | null
  readonly getSkyLut: () => SkyLut | null
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly getCatenaryWires: () => CatenaryWires | null
  readonly getWindField?: () => WindFieldPass | null
  readonly getClothBanners?: () => ClothBanners | null
  readonly getNeighborhood: () => Neighborhood | null
  readonly getWalkInSys: () => WalkInManager | null
  readonly getInteriorSys: () => InteriorSystem | null
  readonly getCarplayUnit: () => CarPlay | null
  readonly getRacing: () => RacingFeature | null
  readonly getPlayHooks: () => PlayHooks | null
  readonly getShaderProbeGpu: () => ShaderProbeGpu | null
  readonly getTaaPass: () => TaaPass | null
  readonly getClock: () => OverlayTimestampClock | null
  readonly getEagerAll: () => boolean
  readonly getSeenFirst: () => number
  readonly getFroxelFogNeedsReset: () => boolean
  readonly setFroxelFogNeedsReset: (needsReset: boolean) => void
  readonly shedding: (step: QualityStep) => boolean
}

export interface OverlayRenderer {
  readonly overlayPasses: OverlayPasses
  readonly lastCatenaryActive: boolean
  readonly renderGraph?: RenderGraph
  renderGraphStats?(): ReturnType<RenderGraph['stats']>
  resetStats(): void
  draw(frame: OverlayFrameInput): OverlayDrawResult
  destroy?(): void
}
