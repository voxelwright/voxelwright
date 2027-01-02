import type { Offscreen } from '../../../../../engine/probe/gpu.ts'
import type { AmbientAir } from '../../../../../engine/page/ambient-air.ts'
import type { DrivingVfxPass } from '../../../../../engine/page/driving-vfx.ts'
import type { GpuParticles } from '../../../../../engine/page/gpu-particles.ts'
import type { GpuSdfSculpt } from '../../../../../engine/page/sdf-sculpt.ts'
import type { GpuSmokeGrid } from '../../../../../engine/page/smoke-grid.ts'
import type { VolumetricClouds } from '../../../../../engine/page/volumetric-clouds.ts'
import type { ShallowWaterWakes } from '../../../../../engine/page/water.ts'
import type { World } from '../../../../../engine/page/world.ts'
import type { RacingRibbonPass } from '../../../../../engine/page/racing/racing-line.ts'
import type { SpanFog } from '../../../../../engine/page/span-fog.ts'
import type { SpanGlow } from '../../../../../engine/page/span-glow.ts'
import type { QualitySpec, QualityTier } from '../../../../../engine/page/perf-mode.ts'
import type { CarPlay } from '../../../../../engine/page/carplay.ts'
import type { CarReflectionQuality } from '../../../../../engine/page/perf-mode.ts'
import type { CarReflectionsStats } from '../../../../../engine/page/car-reflections.ts'
import type { CatenaryWires } from '../../../../../engine/page/catenary-wires.ts'
import type { ClothBanners } from '../../../../../engine/page/cloth-banners.ts'
import type { WindFieldPass } from '../../../../../engine/page/wind-field.ts'
import type { CombatTools } from '../../../../../engine/page/combat-api.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import type { Far } from '../../../../../engine/page/far.ts'
import type { RacingFeature } from '../../../../../engine/page/features/racing.ts'
import type { FroxelFogPass } from '../../../../../engine/page/froxel-fog.ts'
import type { Marcher, OverlayTemporal, View } from '../../../../../engine/page/march.ts'
import type { Neighborhood } from '../../../src/neighborhood.ts'
import type { SourceDisplayPass } from '../../../../../engine/page/oracle-glb.ts'
import type { People } from '../../../../../engine/page/people.ts'
import type { Pieces } from '../../../../../engine/page/pieces.ts'
import type { Passes } from '../../../../../engine/page/plugins.ts'
import type { PodiumReflection } from '../../../../../engine/page/podium-refl.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { RenderGraph } from '../../../../../engine/page/render-graph.ts'
import type { QualityStep } from '../../../../../engine/page/res-governor.ts'
import type { ShaderProbeGpu } from '../../../../../engine/page/shader-probe.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'
import type { StreetTrees } from '../../../../../engine/page/street-trees.ts'
import type { StreetTreeView } from '../../../../../engine/page/street-tree-view.ts'
import type { Fittings } from '../../../../../engine/page/fittings.ts'
import type { FittingsView } from '../../../../../engine/page/fittings-view.ts'
import type { TaaPass } from '../../../../../engine/page/taa.ts'
import type { UpscaleMode } from '../../../../../engine/page/taa-config.ts'
import type { Tracks } from '../../../../../engine/page/tracks.ts'
import type { Under } from '../../../../../engine/page/under.ts'
import type { JetPlumes } from '../features/jetpack.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { Wand } from '../../../../../engine/page/wand.ts'
import type { Wheels } from '../../../../../engine/page/wheels.ts'
import type { PlayHooks } from '../../../../../engine/page/main/types.ts'
import type { CameraShot } from './camera.ts'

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
  /** The time what moves in the air is drawn at: a shared world's where there is one, else `seconds`. */
  readonly airSeconds?: number
  readonly dt: number
  readonly worldRate?: number
  readonly qualityTier?: QualityTier
  readonly qualitySpec?: QualitySpec
  readonly groundY?: number
  readonly groundSlope?: number
  readonly aspect: number
  readonly flags: number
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
  /** The frame drew the sun's shadows of moving things (dynamic-shadows.ts): the shade under them is then not thrown by the sun too. */
  readonly dynShadowRan: boolean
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
  readonly activeProbe: OverlayProbeTarget | null
}

export interface OverlayDrawResult {
  drewPieces: boolean
  lastCatenaryActive: boolean
  /** Visible occupied glass needs the fogged scene before temporal resolve. */
  deferCockpit: boolean
  froxelFogRan: boolean
  /** The fog shown was made by an earlier frame (its passes wrote no timestamps). */
  fogCarried: boolean
  deferredFroxelSkyWeight: number | null
  /** True when sculpted vehicle glass wrote TAA reactive weights before post-overlay FX. */
  glassWroteReactive?: boolean
}

export interface OverlayRendererDeps {
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly renderGraph?: RenderGraph | undefined
  readonly canvas: Pick<HTMLCanvasElement, 'width' | 'height'>
  readonly phone: boolean
  readonly query: Pick<URLSearchParams, 'get'>
  readonly off: ReadonlySet<string>
  readonly march: Marcher
  readonly farModel: Pick<Far, 'depth'>
  readonly billowsAsked: boolean
  readonly initialCarReflections?: CarReflectionQuality
  readonly podiumHost: boolean
  readonly pluginDraws: Pick<Passes, 'draw'>
  readonly getSourceDisplay?: () => SourceDisplayPass | null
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
  /** The jetpack's flames and the air off its fins (#2451), or null while it is out. */
  readonly getJetPlumes?: () => JetPlumes | null
  readonly getRacingRibbon?: () => RacingRibbonPass | null
  readonly ensureRacingRibbon?: () => void
  readonly getSpanGlow?: () => SpanGlow | null
  readonly ensureSpanGlow?: () => void
  readonly getSpanFog?: () => SpanFog | null
  readonly ensureSpanFog?: () => void
  /** The hour the place is lit for, or null while it has its own light. */
  readonly getHour?: () => number | null
  readonly getRoosterParticles?: () => GpuParticles | null
  readonly getShallowWaterWakes?: () => ShallowWaterWakes | null
  readonly ensureShallowWaterWakes?: () => Promise<void> | void
  readonly getDebrisParticles?: () => GpuParticles | null
  readonly getGpuSmokeGrid?: () => GpuSmokeGrid | null
  readonly getGpuSdfSculpt?: () => GpuSdfSculpt | null
  readonly getVolClouds?: () => VolumetricClouds | null
  readonly getWorld?: () => World | null
  readonly getRoadEpoch?: () => number
  readonly skyLos?: (ax: number, ay: number, az: number, bx: number, by: number, bz: number) => number | boolean
  readonly groundAtM?: (xM: number, zM: number) => number | null
  readonly getCombat: () => CombatTools | null
  readonly getStaff: () => Wand | null
  readonly getPodiumRefl: () => PodiumReflection | null
  readonly getSkyLut: () => SkyLut | null
  readonly getFroxelFog: () => FroxelFogPass | null
  readonly getMarineStrength?: () => number
  readonly getCatenaryWires: () => CatenaryWires | null
  readonly getWindField?: () => WindFieldPass | null
  readonly getClothBanners?: () => ClothBanners | null
  readonly getStreetTrees?: () => StreetTrees | null
  readonly getStreetTreeView?: () => StreetTreeView | null
  readonly getFittings?: () => Fittings | null
  readonly getFittingsView?: () => FittingsView | null
  readonly getTileWorker?: () => Worker | null
  readonly getNeighborhood: () => Neighborhood | null
  readonly getWalkInSys: () => WalkInManager | null
  readonly getCarplayUnit: () => CarPlay | null
  readonly getRacing: () => RacingFeature | null
  readonly getPlayHooks: () => PlayHooks | null
  /** Who has the camera in place of the play camera (the intro, a garage), if anyone. */
  readonly getShot: () => CameraShot | null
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
  carReflectionsStats?(): CarReflectionsStats
  resetStats(): void
  draw(frame: OverlayFrameInput): OverlayDrawResult
  /** Releases viewport-sized overlay textures (scene-color copy, car reflections, Hi-Z pyramid, graph transients) before refit/hide (#2641). */
  releaseScreenTargets?(): void
  destroy?(): void
}
