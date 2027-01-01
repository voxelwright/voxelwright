// The marcher's public interface, its options and the feeds other passes hand it (#1603).
import type { QualityTier } from '../perf-mode.ts'
import type { GtaoTimestampWrites, GtaoStats } from '../gtao.ts'
import type { GiEmissiveInput, WorldVoxelizer } from '../gi-world.ts'
import type { FlowingPoolBounds, WaterCausticsInput } from '../water.ts'
import type { SkylineQuadrantRadiance, SkylineScreenPlacement } from '../youtube-skyline.ts'
import type { Target } from '../../probe/gpu.ts'
import type { PortalJunction } from '../portal.ts'
import type { CameraDescriptor } from '../screens.ts'
import type { LookThemeId, GlowLookInput, DofSettings } from '../looks.ts'
import type { PostFx, PortalMask, GlowSource, GlowPass } from '../glow.ts'
import type { PhotoConfig, PhotoStats, PhotoModePass } from '../photo.ts'
import type { DynamicShadows } from '../dynamic-shadows.ts'
import type { CatenaryWires } from '../catenary-wires.ts'
import type { SkyLut } from '../sky-lut.ts'
import type { VolumetricClouds } from '../volumetric-clouds.ts'
import type { VoxelGIPass } from '../gi.ts'
import type { Phase6GiController } from '../phase6-gi.ts'
import type { RestirDIPass } from '../restir.ts'
import type { TaaPass, TaaInput, FrameInterpInput } from '../taa.ts'
import type { FroxelFogPass, FroxelOrographicParams, FroxelWakeInput, FroxelFogUpdateParams } from '../froxel-fog.ts'
import type { Rewind } from '../rewind.ts'
import type { VoxelBvh, VoxelBvhOptions } from '../voxel-bvh.ts'
import type { DynamicSbvRenderer, DynamicSbvRendererOptions } from '../dynamic-sbv.ts'
import type { DecalSystem, WorldDecalInput } from '../decals.ts'
import type { SdfSculpt } from '../sdf-sculpt.ts'
import type { GroundTrails } from '../ground-trails.ts'
import type { BrickSurfacePass } from '../brick-surface.ts'
import type { WindFieldPass } from '../wind-field.ts'
import type { TreeVeil } from '../tree-veil.ts'
import type { SunComputeStats } from '../sun-compute.ts'
import type { RoadProfiles } from '../marks.ts'
import type { Car } from '../street-api.ts'
import type { SunMaps } from '../sun.ts'
import type { Span } from './span.ts'
import type { LocalLights } from '../lights.ts'
import type { TubeLights } from '../tube-lights.ts'
import type { WorkbenchKnobsGpu } from '../workbench-knobs.ts'
import type { RenderGraphStats } from '../render-graph.ts'
import type { VisHit } from '../wand.ts'
import type { BufferFrame } from '../buffer-qa.ts'
import type { EnvProbeStats, EnvProbeSize } from '../env-probe.ts'

export interface View {
  /** Where the eye is, in 10 cm world cells (#397). */
  eye: readonly [number, number, number]
  /** Where the eye is in fine cells (`eye * FINE`), exposed for inspection alongside `eye` under `?fine=1/2` (#397). */
  eyeFine?: readonly [number, number, number]
  forward: readonly [number, number, number]
  right: readonly [number, number, number]
  up: readonly [number, number, number]
  tanHalf: number
}

export interface MarcherDrawExtra {
  /** Halton(2, 3) sub-pixel jitter in render-res pixels ([-0.5, 0.5]). Defaults to [0, 0]. */
  readonly jitter?: readonly [number, number]
  /** Invalidate previous camera pose so motion vectors output exact (0, 0) on cuts/teleports. */
  readonly resetHistory?: boolean
  /** Monotonic frame counter seeding GTAO's spatio-temporal Hilbert + R2 noise (0 for deterministic checks). */
  readonly gtaoFrame?: number
  /** Optional GPU timestamp writes spanning the compute GTAO passes. */
  readonly gtaoTiming?: GtaoTimestampWrites
  /** Physically based Sky-View / Aerial Perspective LUT blend weight in [0, 1] (0 = legacy analytic sky). */
  readonly skyLutBlend?: number
  /** Unclamped physical sun unit direction for Sky-View LUT sampling. */
  readonly skySunDir?: readonly [number, number, number]
  /** Linear exposure multiplier applied to Sky-View & Aerial Perspective radiance (base exposure). */
  readonly skyExposure?: number
  /** Decoupled visible-sky gain (default `1.0`), wired into `skyBasePhys()` and analytic `skyBase()` (#1042). */
  readonly visibleSkyGain?: number
  /** Decoupled reflected-sky gain (default `1.0`), wired into `reflSkyBasePhys()` and PBR `envSky` (#1042). */
  readonly reflectedSkyGain?: number
  /** Reflected-sky whitening, 0..1 (default `0`): pulls the reflected sky's channels toward its brightest so cars keep today's pale reflection under a cobalt sky (Style C, #1051). */
  readonly reflectedSkyWhiten?: number
  /** Style C Bay water shading weight, 0..1 (default `0`, #1159). */
  readonly bayWaterStyle?: number
  /** Style C clean saturated lawn variation weight, 0..1 (default `0`, #1159). */
  readonly foliageClean?: number
  /** Decoupled diffuse sky SH irradiance exposure (`evalSkyIrradianceSH`). Defaults to `skyExposure` (#1042). */
  readonly skyShExposure?: number
  /** Decoupled aerial-perspective / haze exposure (`sampleAerialPerspective` & analytic `hazeColour`). Defaults to `skyExposure` (#1042). */
  readonly aerialExposure?: number
  /** Weather overcast desaturation amount in [0, 1] for Sky-View LUT. */
  readonly skyOvercast?: number
  /** Physical aerial perspective blend strength in [0, 1]. */
  readonly aerialStrength?: number
  /** Camera altitude above sea level in km. */
  readonly camAltKm?: number
  /** Smooth daylight factor in [0, 1] (0 at night, 1 in full day). */
  readonly dayFade?: number
  /** Suppresses legacy 2D cloud plane on open sky pixels when volumetric 3D clouds composite after `farModel.draw`. */
  readonly volCloudsActive?: boolean
  /** Enables dynamic-object directional sun shadow sampling (`@group(3)`) in `march-shade.ts`. */
  readonly dynShadowActive?: boolean
  /** Enables 512-light 3D frustum-clustered local-light shading (`@group(2)`) in `march-shade.ts`. */
  readonly clusterActive?: boolean
  /** Skips transient local lights for repeatable comparison shots. */
  readonly skipLocalLights?: boolean
  /** Skips the GTAO compute passes and binds the 1.0 fallback AO view without switching shade pipelines (`gtaoOff` shed step, #2114). */
  readonly skipGtao?: boolean
  /** Skips GI compute passes and zeroes `moonshotInfo.z` + binds `zeroHalfView` without switching shade pipelines (`giOff` shed step, #2646). */
  readonly skipGi?: boolean
  /** Skips ReSTIR-DI compute passes and zeroes `moonshotInfo.w` + binds `zeroHalfArrayView` (falling through to clustered lights) without switching shade pipelines (`restirOff` shed step, #2646). */
  readonly skipRestir?: boolean
  /** Suppresses legacy `inFog()` in `march-shade.ts` when 3D froxel volumetric fog composites after overlays, and zeroes the
   * bank's thickness (`g.fog.x`) so that the far model, which reads it, is not fogged a second time (#407). */
  readonly froxelFogActive?: boolean
  /** Enables live Voxel-Native 3D Clipmap GI + SVGF (`gi.ts` + `gi-world.ts`). */
  readonly giActive?: boolean
  /** Hard temporal reset for GI clipmap + SVGF history on teleports/cuts/hour jumps. */
  readonly giReset?: boolean
  /** Resets only SVGF screen-space temporal history (preserving the 3D multi-bounce clipmap cache) on blasts/edits. */
  readonly giSvgfReset?: boolean
  /** Forces full clipmap voxelization + injection (no slice amortization) e.g. right after a blast/edit. */
  readonly giForceFull?: boolean
  /** The bounce light's volumes stay as the last frame left them (turns.ts): neither voxelized nor lit again, unless this is a reset, a full refresh or a timed frame. */
  readonly giCarry?: boolean
  /** Steady-state Z-slice amortization stride for clipmap updates (`1..8`, default `4`). */
  readonly giAmortizeStride?: number
  /** Active world flames `[x, y, z, ...]` (cells) injected into GI clipmap emissive cache. */
  readonly giFlames?: Float32Array
  /** Indirect diffuse GI gain calibrated against PR #213 daylight contrast (default `0.88`). */
  readonly giGain?: number
  /** Optional GPU timestamp writes for GI cascade, trace, and SVGF (strictly matched begin/end pairs per phase). */
  readonly giTiming?: {
    readonly cascadeBegin?: GPUComputePassTimestampWrites
    readonly cascadeEnd?: GPUComputePassTimestampWrites
    readonly trace?: GPUComputePassTimestampWrites
    readonly svgfBegin?: GPUComputePassTimestampWrites
    readonly svgfEnd?: GPUComputePassTimestampWrites
  }
  /** Enables live ReSTIR-DI shadowed local-light resampling (`restir.ts`) when local lights > 0. */
  readonly restirActive?: boolean
  /** Hard temporal reset for ReSTIR-DI reservoirs on teleports/cuts/hour jumps. */
  readonly restirReset?: boolean
  /** Monotonic frame counter seeding ReSTIR-DI RNG & Vogel disk jitter. */
  readonly restirFrame?: number
  /** Seconds since the last drawn frame (not slowed): ReSTIR's temporal cap and denoise blend follow it (#662). A 60 Hz frame when left out. */
  readonly restirDt?: number
  /** Phase 6 (#1768): Enable LOD/disocclusion-aware ReSTIR reservoir reuse (default `true`). */
  readonly restirLodAware?: boolean
  /** Phase 6 (#1768): Active destruction/world-edit spheres invalidating ReSTIR temporal history on Frame 0. */
  readonly restirEditRegions?: readonly { readonly centerWorld: readonly [number, number, number]; readonly radiusCells: number }[]
  /** Monotonic frame counter seeding 2x2 Bayer temporal rough GGX reflection accumulation. */
  readonly reflFrame?: number
  /** Optional dynamic neon/video/headlight/blast GI emitters forwarded into `WorldVoxelizer`. */
  readonly giEmitters?: readonly GiEmissiveInput[]
  /** Optional skyscraper YouTube/video quadrant radiance forwarded into `WorldVoxelizer`. */
  readonly giSkylineRadiance?: SkylineRadianceFeed | null
  /** Optional elevated flowing-water pool bounds projecting local caustics when water caustics are active. */
  readonly waterCausticsPool?: FlowingPoolBounds | null
  /** Frame delta time in seconds used to step active deferred decal lifetimes/wash-off. */
  readonly dt?: number
  /** Pure Studio Podium fast-path (#584): replaces 3D octree beam+vis+GTAO+GI+ReSTIR with analytic floor visibility. */
  readonly podiumActive?: boolean
  /** True for auxiliary camera renders (`renderAuxView`) so stateful sub-renderers keep main-camera TAA/Hi-Z history intact. */
  readonly preserveHistory?: boolean
}

export interface SkylineRadianceFeed {
  readonly radiance: SkylineQuadrantRadiance
  readonly placement: SkylineScreenPlacement
  readonly gain?: number
}

export interface PortalRenderTarget {
  readonly id: string
  readonly target: Target
  readonly view?: View
  readonly junction?: PortalJunction
  readonly camera?: CameraDescriptor
  readonly clip?: readonly [number, number, number, number]
  readonly flags?: number
  readonly theme?: LookThemeId
}

export interface GlowPresentOptions {
  readonly rain?: number
  readonly time?: number
  readonly grade?: readonly [number, number]
  readonly night?: number
  readonly tint?: readonly [number, number, number]
  readonly drive?: number
  readonly drift?: number
  readonly fx?: PostFx | null
  readonly depth?: GPUTextureView | null
  readonly portal?: PortalMask | null
  readonly look?: Partial<GlowLookInput> | null
}

export interface PhotoCaptureOptions {
  readonly view?: View
  readonly size?: readonly [number, number]
  readonly flags?: number
  readonly time?: number
  readonly config?: Partial<PhotoConfig>
  readonly extra?: MarcherDrawExtra
  readonly target?: Target
  readonly presentTo?: GPUTextureView | null
}

export interface PhotoCaptureResult {
  readonly source: GlowSource
  readonly texture: GPUTexture
  readonly look: GlowLookInput
  readonly stats: PhotoStats
  readonly photo: PhotoModePass
}

export interface AuxViewOptions {
  readonly clip?: readonly [number, number, number, number]
  readonly only?: readonly [number, number, number, number]
  readonly extra?: MarcherDrawExtra
}

export interface BufferCaptureOptions {
  readonly color?: GPUTextureView
  readonly width?: number
  readonly height?: number
  readonly includeVis0?: boolean
}

export type WaterCausticsOptions = Partial<Omit<WaterCausticsInput, 'anchor' | 'time' | 'sunDir' | 'sunColor'>>

export interface MarcherExternalPasses {
  readonly dynShadows?: DynamicShadows | null
  readonly catenaryWires?: CatenaryWires | null
  readonly skyLut?: SkyLut | null
  readonly volClouds?: VolumetricClouds | null
  readonly gi?: VoxelGIPass | null
  readonly phase6Gi?: Phase6GiController | null
  readonly restir?: RestirDIPass | null
  readonly glow?: GlowPass | null
  readonly taa?: TaaPass | null
  readonly froxelFog?: FroxelFogPass | null
  readonly rewind?: Rewind | null
  readonly voxelBvh?: VoxelBvh | null
  readonly dynamicSbv?: DynamicSbvRenderer | null
  readonly decalSystem?: DecalSystem | null
  readonly sdfSculpt?: SdfSculpt | null
  readonly groundTrails?: GroundTrails | null
  readonly brickSurface?: BrickSurfacePass | null
  readonly windField?: WindFieldPass | null
}

export interface OverlayTemporal {
  /** Render pixels per display pixel for mipmapped albedo. One on non-temporal views. */
  readonly textureScale?: number
  readonly ndcJitter: readonly [number, number]
  readonly prevView: View | null
  readonly prevAspect: number
  readonly writeVelocity: boolean
}

export interface MarcherQualityFlags {
  readonly qualityTier?: QualityTier
  readonly gtao?: boolean
  readonly autotile?: boolean
  readonly taaMeta?: boolean
  readonly sparseVis?: boolean
  readonly splitRefl?: boolean
  readonly gi?: boolean
  readonly restir?: boolean
  readonly mirrors?: boolean
  readonly brickSurface?: boolean
  readonly groundTrails?: boolean
  readonly foliageShade?: boolean
  readonly foliageWarp?: boolean
  readonly upperWindow?: boolean
  readonly layeredAsphalt?: boolean
  readonly fastShade?: boolean
}

/** Six disjoint tiled shade pipelines (`[fallback, sky, ground, wall, soft, surveyed]`, WS1 slice S7a, #2646, #2855). */
export type TiledShadePipelines = readonly [
  GPURenderPipeline,
  GPURenderPipeline,
  GPURenderPipeline,
  GPURenderPipeline,
  GPURenderPipeline,
  GPURenderPipeline,
]

/** Compile-time telemetry for one variant's 6 disjoint tiled class pipelines (ms, #2646 S7a, #2855). */
export interface ShadeClassCompileRecord {
  /** Per-bucket driver compile durations in ms: `[fallback, sky, ground, wall, soft, surveyed]`. */
  readonly buckets: readonly [number, number, number, number, number, number]
  /** Sum of the 6 per-bucket compile durations in ms. */
  readonly total: number
  /** Wall-clock ms across the 6-pipeline batch (excluding pre-dismiss loader queue wait). */
  readonly wall: number
}

/** Marcher telemetry snapshot for upgrade-warmed tiled class pipeline compiles (#2646 S7a). */
export interface ShadeClassCompileMs extends ShadeClassCompileRecord {
  /** Shade variant key of the most recently compiled tiled class set. */
  readonly key: string
  /** Recorded compile timings keyed by shade variant key. */
  readonly byVariant: Readonly<Record<string, ShadeClassCompileRecord>>
}

export interface Marcher {
  /** The last draw used the requested glass pipeline, including any reflections. */
  readonly glassReady: boolean
  /** How many `march-shade` pipelines have been drawn with for the first time: WebKit compiles a pipeline's Metal at
   * its first draw, on the GPU process's one serial queue (#431), seconds on a phone, and the crash box keeps each (#707). */
  readonly coldShadeDraws: number
  /** Resolves once any in-flight asynchronous march, GTAO, or reflection pipeline compilations finish. */
  whenWarm(): Promise<void>
  /** Warms the active clustered-light shade variant(s) once `localLights.clustered` is attached so first car/lamp lights never trigger a late compile (#1611). */
  warmClusterShade?(): Promise<void>
  /** Atomically updates quality/tier render flags and asynchronously warms the target tier's active day + night shade pipelines without compiling intermediate permutations (#1796). */
  applyQualityFlags?(flags: MarcherQualityFlags): void
  /** Clears or updates the boot-time clustered-lights expectation (e.g. if `initClustered()` fails, so non-clustered night fallback can compile, #1796). */
  setClusterExpected?(expected: boolean): void
  /** Draws the world into `to`, and how far off each pixel's thing is into its depth. */
  draw(encoder: GPUCommandEncoder, to: Target, view: View, flags: number, time: number, timing?: GPURenderPassTimestampWrites, /** Only these pixels of `to` are drawn: x, y, width, height. */ only?: readonly [number, number, number, number], /** Looks begin at this plane and not at the eye: its normal (pointing the way the looks go) and how far along it the plane is, in 10 cm world cells. */ starts?: readonly [number, number, number, number], extra?: MarcherDrawExtra): void
  /** Attaches external Wave 1-3 passes (`dynShadows`, `skyLut`) to `@group(3)` of Pass 2 deferred shading (zero per-frame allocs). */
  setExternalPasses(ext: MarcherExternalPasses): void
  /** Whether compute GTAO ran on the most recent `draw()`. */
  readonly gtaoRan: boolean
  /** Whether live Voxel-Native GI + SVGF (or Phase 6 SHaRC GI) ran on the most recent `draw()`. */
  readonly giRan: boolean
  /** Whether it traced the cascades as an earlier frame left them (`giCarry`): their timestamps were not written. */
  readonly giCarried: boolean
  /** Whether legacy Voxel-Native GI cascades (`extGi`) ran on the most recent `draw()` (false when Phase 6 SHaRC handled GI). */
  readonly legacyGiRan: boolean
  /** Whether live ReSTIR-DI shadowed local-light resampling ran on the most recent `draw()`. */
  readonly restirRan: boolean
  /** Tier/query-controlled LOD & disocclusion-aware ReSTIR temporal reuse switch (#1768). */
  restirLodAware: boolean
  /** Shared compute `@group(1)` bind group layout (`g`, `pool`, `top`) for ReSTIR-DI voxel shadow traversal. */
  readonly worldBindGroupLayout: GPUBindGroupLayout
  /** 64-tree voxel occlusion WGSL (`traceShadowRay`) wired into `createRestirDI({ occlusionWgsl })`. */
  readonly restirOcclusionWgsl: string
  /** Latest compute GTAO pass statistics (null when `?gtao=0` or unavailable). */
  readonly gtaoStats: GtaoStats | null
  /** Latest single-dispatch compute sun-tile updater statistics (null when `?sun_compute=0` or unavailable). */
  readonly sunComputeStats: SunComputeStats | null
  /** Notifies temporal lighting & Phase 6 caches (SHaRC/NAADF/ReSTIR) of a destroyed/edited world box `[x0,y0,z0,x1,y1,z1]` in cells (#1768). */
  notifyWorldEdit?(box: readonly [number, number, number, number, number, number]): void
  /** Notifies Phase 6 brick/NAADF caches that an L0/L2 world sector streamed in or published an edit (#1768). */
  notifySectorReady?(editBox?: readonly [number, number, number, number, number, number] | null): void
  /** The world's buffers on the GPU are others than they were (world.ts `trade`): they are bound again. */
  rebind(): void
  /** The road's paint and rails (#450, marks.ts `grid`), drawn by a Bay world's march from now on. */
  marks(bytes: ArrayBuffer, onFinish?: (profiles: RoadProfiles) => void): number
  roadWeather(parked: ReadonlyMap<number, Car> | undefined, detailed: boolean): void
  roadField(knots: Float32Array<ArrayBuffer>, walk?: Float32Array<ArrayBuffer>): void
  /** The wall planes round the eye (wall-surface.ts, #1440). */
  wallField(planes: Float32Array<ArrayBuffer>): void
  /** Far outer wall planes for the facades of levels 1..5 round the eye (wall-surface.ts, #2580). */
  farWallField(planes: Float32Array<ArrayBuffer>): void
  /** Nearby elevated bridge spans round the eye for straight deck lines and barriers (bridge-surface.ts, #2839). */
  bridgeField?(data: Float32Array<ArrayBuffer>): void
  /** Where the far model (far.ts) takes over from the cells. */
  farCover(corner: readonly [number, number], size: number, reach: number, held: Uint32Array<ArrayBuffer>, wedge?: readonly number[] | null, keep?: readonly number[] | null, edits?: readonly (readonly number[])[]): void
  /** Rebuilds the marcher's shaders while the page runs (#264, workshop). `change` is given the shading's text;
   *  `changeTrace`, if any, the visibility trace's and the sun lines' (#704: the ledger swaps a cut's switch in either). */
  reshade(change: (wgsl: string) => string, changeTrace?: (wgsl: string) => string): Promise<{ compiled: number; ms: number }>
  /** Debug only (#704): the same texts compiled and thrown away, with no pipeline made of them: whether a change to
   *  the shaders is WGSL at all, in the seconds that takes on any adapter. Rejects with the compiler's words. */
  checkShaders(change: (wgsl: string) => string, changeTrace?: (wgsl: string) => string): Promise<void>
  /** Draws a few tiles of the sun's maps as they stand for this view. */
  tend(encoder: GPUCommandEncoder, view: View, ready: boolean | number, most?: number, timing?: { querySet: GPUQuerySet; begin: number; end: number }): number
  /** The sun's maps: an edit must spoil the tiles it touches. */
  readonly sun: SunMaps
  /** The colours and materials as the GPU holds them, for whatever else is drawn into the picture. */
  readonly looks: GPUBuffer
  /** What the shaders are told of the view, the boxes and the sun's maps (GLOBALS), for whatever else is lit by them. */
  readonly globals: GPUBuffer
  /** Anchor-relative previous-frame `prevViewProj` and shade-extra uniforms shared with `far.ts` velocity output (#1181). */
  readonly shadeExtra: GPUBuffer
  /** Dynamic local lights shared across march, pieces, people and wheels. */
  readonly localLights: LocalLights
  /** Analytical linear LED tube lights and darkroom studio backdrop shared across march, pieces, and wheels (#630). */
  readonly tubeLights: TubeLights
  /** Live hot-swappable Asset Workbench uniform override block (#584). */
  readonly knobs: WorkbenchKnobsGpu
  /** Workbench-only lazy Pass-2 shader probe capturing exact world/podium/sky shading terms for 1..64 pixels. */
  probeShade(encoder: GPUCommandEncoder, to: Target, queryBuf: GPUBuffer, worldTexView: GPUTextureView, scissor: readonly [number, number, number, number]): void
  /** Glass pane transmittance & distance target for downstream passes. */
  panes(size: readonly [number, number]): GPUTextureView
  /** The dynamic sun shadow map's uniform, depth array and compare sampler (fallbacks while none is attached), for overlay receivers. */
  dynShadowSource(): { readonly uniform: GPUBuffer; readonly view: GPUTextureView; readonly sampler: GPUSampler }
  /** Analytic screen-space motion vectors (rg16float: prevUV - curUV, active sub-rect to.size inside allocSize). */
  readonly velocityView: GPUTextureView
  /** The last frame's motion vectors if they are the size of a target allocated at `size` (to.allocSize), else null: for
   * a pass that draws into the same picture and tells TAA where it has no history (water.ts, #407). */
  velocityFor(size: readonly [number, number]): GPUTextureView | null
  /** World-space surface normals (rgba16float: xyz normal, w roughness; 0 on sky; repurposed as surfaceAux after GTAO). */
  readonly visNormalView: GPUTextureView
  /** Per-pixel demodulation albedo (rgb) + reactive mask (a) emitted by Pass 2 deferred shading (shares visNormalView after GTAO). */
  readonly surfaceAuxView: GPUTextureView
  /** Sparse half-res primary raymarch + analytic plane re-intersection (zero extra VRAM when false on phones). */
  sparseVis: boolean
  /** Compacted material-split reflection indirect worklist + 2x2 Bayer temporal rough GGX pass (zero extra VRAM when false on phones). */
  splitRefl: boolean
  /** A/B switch (#2646): `cs_refl_classify` writes the half-res G-buffer (default); false draws it in the `march-half-gbuf`
   *  render pass, as does `engine.off` with `csSurfaceGbuf`. Phase 6 GI always takes the render pass. */
  csSurfaceHalfGbuf: boolean
  /** A/B switch (#2646, slice S5): `cs_refl_classify` emits 16x16 disjoint shade-class tile lists and `drawIndirect` args
   *  (default on when compute is available); false or `engine.off` with `tileListsOff` skips tile-list emission for a paired A/B. */
  tileLists: boolean
  /** Whether the last drawn frame emitted 16x16 shade-class tile lists in `cs_refl_classify`. */
  readonly tileListsRan: boolean
  /** Scanline-ordered packed 16x16 horizontal tile-span buffer (`5 * tileMaxTiles` u32s: buckets 0..4), or null until allocated. */
  readonly tileListsBuf: GPUBuffer | null
  /** Linear row-major 16x16 tile-bucket grid (`tileMaxTiles` u32s, `0..4`), or null until allocated. */
  readonly tileGridBuf: GPUBuffer | null
  /** Five-bucket `DrawIndirectParameters` argument buffer (80 bytes: `{ 6, spanCount, 0, 0 }` x 5), or null until allocated. */
  readonly tileArgsBuf: GPUBuffer | null
  /** Per-bucket span capacity (stride in u32s) of `tileListsBuf`. */
  readonly tileMaxTiles: number
  /** Active 16x16 tile grid `[tilesX, tilesY]` of the last frame that emitted tile spans (`[0, 0]` when none). */
  readonly tileGrid: readonly [number, number]
  /** Reads back per-bucket coalesced span counts (`counts`), raw 16x16 tile counts (`tileCounts`), and `vertexCount`s. */
  readShadeTileStats(): Promise<{
    counts: readonly [number, number, number, number, number, number]
    tileCounts: readonly [number, number, number, number, number, number]
    vertexCounts: readonly [number, number, number, number, number, number]
    totalSpans: number
    totalTiles: number
    grid: readonly [number, number]
    maxTiles: number
  } | null>
  /**
   * Returns all 5 disjoint tiled shade pipelines (`[fallback, sky, ground, wall, soft]`) for `variantKey`
   * (defaulting to the current active shade variant) ONLY when all 5 have compiled, or `null` otherwise (#2646, S7a).
   */
  classPipelinesReady(variantKey?: string): TiledShadePipelines | null
  /** Per-class compile durations (ms) recorded for upgrade-warmed tiled shade pipelines (`null` until one set completes, #2646 S7a). */
  readonly classCompileMs: ShadeClassCompileMs | null
  /** Variant keys currently cached or warming in the bounded tiled class pipeline cache (`<= 2` variants, `<= 10` pipelines, #2646 S7a). */
  readonly liveClassVariants: readonly string[]
  /** What wrote the last frame's half-res G-buffer: the switch's other side stands in while the one asked for compiles. */
  readonly halfGbufBy: 'surface' | 'raster' | null
  /** Lightweight `march-shade` fast-path (128 raymarch steps, single-tap sun, sky-only glass, no cluster gobos or asphalt noise; toggleable live). */
  fastShade: boolean
  /** Procedural tile bevel/autotile detail (toggleable live). */
  autotile: boolean
  /** Screen-space half-res GTAO pass (lazily allocates on enable). */
  gtao: boolean
  /** Temporal GTAO mode (`2` vs `3` steps). */
  taaMeta: boolean
  /** Live Track C shader/pass override toggles driven by `QualitySpec` (#1600). */
  brickSurface: boolean
  groundTrails: boolean
  foliageShade: boolean
  foliageWarp: boolean
  upperWindow: boolean
  layeredAsphalt: boolean
  /** Whether the compacted material-split reflection pass ran on the most recent `draw()`. */
  readonly reflRan: boolean
  /** Persistent resource & dispatch statistics for the compacted reflection pass. */
  readonly reflStats: { readonly active: boolean; readonly size: readonly [number, number]; readonly reallocs: number; readonly dispatches: number }
  /** Reads back the most recent compacted reflection worklist dispatch stats (`wgX`, `wgY`, active tile `count`, `totalTiles`). Allocates readback staging lazily on first call. */
  readReflWorklistStats(): Promise<{ wgX: number; wgY: number; count: number; totalTiles: number } | null>
  /** Reads back the most recent sparse-vis edge worklist dispatch stats (`wgX`, `wgY`, active pixel `count`). Allocates readback staging lazily on first call. */
  readEdgeWorklistStats(): Promise<{ wgX: number; wgY: number; count: number } | null>
  /** Primary geometry visibility buffer 0 (rgba32uint: cell xyz, packed kind/level/face/flags w). */
  readonly vis0View: GPUTextureView
  /** Primary geometry visibility buffer 1 (rgba32float: hitT, pane1T, pane1Meta or opaque road slope, depth). */
  readonly vis1View: GPUTextureView
  /** Bound screen-space GTAO texture view (rgba16float: .r = ao, .g = linearZ; 1x1 1.0 fallback when inactive). */
  readonly gtaoView: GPUTextureView
  /** Bound half-res voxel GI irradiance view (rgba16float: .rgb = indirect irradiance; 1x1 zero fallback when inactive). */
  readonly giView: GPUTextureView
  /** Whether the maps are used for shadows (they are, unless a check wants every shadow traced). */
  maps: boolean
  /** Whether the sun follows the real sky: it then empties the maps every minute, and what they miss is traced (#1880). */
  liveSun: boolean
  /** Set when the light goes on by itself, a little at a time (main/atmosphere.ts `follow`): shadows are kept until those of the light's new place are drawn. */
  sunFollows: boolean
  /**
   * What is straight ahead: how far (10 cm world cells), of what, what colour. `plain` asks without the skips over empty
   * air. It traces one ray with a visibility pipeline the frames already use, and compiles one only if none is ready (#1877).
   */
  pick(view: View, plain?: boolean): Promise<{ t: number; material: number; colour: number } | null>
  /**
   * What the last drawn frame saw at viewport `(u, v)` (0..1 from the top left), in `pick`'s shape. It copies one texel
   * of the frame's own visibility textures (`pickVis0`), so it traces nothing either. A feedback report asks this
   * way since #707, when `pick` still drew a pipeline no frame used and its compile held an iPhone's page for 6.6 s.
   * Null before the first frame and on sky.
   */
  pickDrawn(u: number, v: number): Promise<{ t: number; material: number; colour: number } | null>
  /** How many pixels wide a thing must be to be drawn as itself: 1 is every cell that can be seen, 2 is half as fine. */
  detail: number
  /** How hard it rains, 0 to 1. */
  rain: number
  /** How overcast the sky is, 0 to 1. */
  cloud: number
  /** Fraction of daylight dulled by rain, cloud or weather fog at the eye, 0 to 1. */
  readonly dull: number
  /** How bright the sky is: 1 at a clear noon, less in fog, rain and cloud, 0 from dusk to dawn (globals.ts `skyLight`). */
  readonly skyLight: number
  /** How far the sea's fog has come in (#450), 0 to 1. */
  fog: number
  /** Where the fog's front stands (finest cells east). */
  front: number
  /** Set the main view's eye X (10 cm world cells) before collecting street lamps and vehicle meshes. */
  setFogEye(eyeX: number): void
  /** Whether the eye is under the sea. */
  under: boolean
  /** How far the eye is in a room, 0 to 1. */
  roofed: number
  /** Debug only (#704, scripts/frame-ledger.ts): parts of the march left out by name, for costing them by ablation.
   *  `shade`: Pass 2 draws nothing (its targets are still cleared); `refl`: no split reflection passes. The rest
   *  freeze a pass: it is not run and what it last wrote stays bound, so every later pass does the work it did (a
   *  still view only): `beam`, `visCoarse`, `visFlat`, `visEdges`, `vis` (all three, or the one full-size trace),
   *  `gtao` (its depth and normal pre-pass too). `csSurfaceGbuf` leaves nothing out: the half G-buffer is drawn in its
   *  render pass instead of written by `cs_refl_classify`. `tileListsOff` skips 16x16 shade-class tile-list emission
   *  in `cs_refl_classify` for a paired cost check (#2646, slice S5). `classShade` falls back from 5-bucket tiled
   *  indirect class shading to the full-screen monolith `draw(3)` for parity and paired A/B checks (slice S7b). `lampTiles`
   *  draws a day with only shop lamps lit by the night class set alone (#2855). Null: all drawn. */
  ablate: ReadonlySet<string> | null
  /** Debug only (#704): the key of the shading pipeline the last picture was drawn with, and whether it was the one
   *  asked for (not another variant standing in while that one compiles). A timing waits for `wanted`. */
  readonly shadeDrawn: {
    key: string
    wanted: boolean
    requestedKey: string
    requestedState: 'cold' | 'warming' | 'ready' | 'failed'
    localLights: boolean
    mirrors: boolean
    tiled: boolean
    /** Tiled, and by day shared between the day set and, where a lamp reaches, the night set (#2855). */
    lampSplit: boolean
  }
  /** Debug only (#704, main.ts `stepsBy`): a step-count picture (`COUNT`) is traced as a frame is, with the beam's head
   *  start, the sparse visibility's flat fill (a pixel it fills counts 1) and the look through glass, where without
   *  this it is one plain ray a pixel. */
  countAsDrawn: boolean
  /** How far windows, lamps and signs are lit, 0 to 1. */
  readonly lights: number
  /** The lettering boards' own light (letterlight.ts). */
  letters(data: Float32Array | null): void
  /** Where the light comes from, how much of the day it is (1 day, 0 night) and how low the sun (1 at the horizon). */
  /** `direct` (0 to 1, default 1) scales the sun's own light alone: it is 0 once the sky's sun has set, while `day` still says how much of the day the sky has (#407). */
  readonly overlaySun: readonly [number, number, number, number]
  readonly overlayAmbient: readonly [number, number, number, number]
  readonly overlayHorizon: readonly [number, number, number]
  /** The horizon under the sun, which a low one sets alight; by day and by night the same as `overlayHorizon`. */
  readonly overlayHorizonSun: readonly [number, number, number]
  readonly overlayFogTint: readonly [number, number, number]
  light(sun: readonly [number, number, number], day: number, low: number, direct?: number): void
  readonly day: number
  /** Base atmosphere and sunlight shared by detail drawn over the voxel walls. */
  readonly direct: number
  readonly aerialView: GPUTextureView
  /** The sky's look table and its sampler: the far model's sea and hills end in the sky as it is drawn (far.ts farAir). */
  readonly skyView: GPUTextureView
  readonly skyViewSampler: GPUSampler
  readonly skySh: GPUBuffer
  /** March cells per 10 cm world cell, including in the shared atmosphere. */
  readonly fineScale: number
  /** The air (#450): haze and cloud against the town's own (1), and a sky of its own by day. */
  air: Air
  /** The landmarks as the night knows them (heroes.rs `night`). Eight at most. */
  beacons: readonly Beacon[]
  /** The bridge whose roadway is drawn as smooth as it was built, not in its cells' steps (span.ts, #2325), and which is lit by night (span-light.ts), or null. */
  span: Span | null
  /** Neon blade signs' light emitters (`Globals.neon`, #429). Up to `NEON_LIGHTS`. */
  neonLights: readonly NeonLight[]
  /** Multiplies the light neon blade signs throw on walls and roofs (0 to 3, 1 as made; the Race Tuner's Street neon). */
  neonGain: number
  /** The window screen (#450, eggs.ts). */
  readonly screen: { readonly texture: GPUTexture; readonly view: GPUTextureView; up: number; moon: number; sky: boolean; portal: boolean; rect: [number, number, number, number] }
  /** The moon (#524). */
  moon: Moon
  /** Latest Render Graph transient VRAM aliasing & pass-merge telemetry (#1495). */
  renderGraphStats(): RenderGraphStats
  /** Destroys screen-sized targets (vis/aux/GTAO/reflections/transient pool) so orientation flips or background hides avoid overlapping VRAM (#1733). */
  releaseScreenTargets(): void
  /** Releases all GPU buffers, textures, render graph pools, and sub-passes owned by the marcher (#1495). */
  destroy(): void
  /** Active stylised look theme (`'natural'` default, loaded from saved preference). */
  readonly lookTheme: LookThemeId
  /** Active McGuire velocity-tile motion blur strength in `[0, 1]`. */
  readonly motionBlur: number
  /** Active halo-free Depth of Field + bokeh settings, or null when off. */
  readonly dof: DofSettings | null
  /** Whether optical-flow-free frame interpolation is enabled. */
  readonly frameInterp: boolean
  /** Whether reduced-motion preference is active (zeroes motion blur and speed lines). */
  readonly reducedMotion: boolean
  /** Whether the most recent frame was a camera cut / history reset. */
  readonly cameraCut: boolean
  /** Switches active stylised look theme. */
  setLookTheme(theme: LookThemeId, persist?: boolean): LookThemeId
  /** Sets McGuire motion-blur strength `[0, 1]` and optional max blur radius `[4, 48]` px. */
  setMotionBlur(strength: number, maxPx?: number): void
  /** Sets halo-free Depth of Field + anamorphic bokeh settings (or `null` to disable). */
  setDof(dof: DofSettings | null): void
  /** Toggles optical-flow-free frame interpolation on `taa.interpolateFrame`. */
  setFrameInterp(enabled: boolean): void
  /** Overrides `prefers-reduced-motion` guard for testing or accessibility settings. */
  setReducedMotion(reduced: boolean): void
  /** Builds a `GlowLookInput` populated with `surfaceAuxView`, `vis0View`, `vis1View`, `velocityView`, `depthView`, theme, motion blur, DoF, `reducedMotion`, and `cameraCut`. */
  buildGlowLook(extra?: Partial<GlowLookInput>): GlowLookInput
  /** Resolves TSR/TAA via attached `taa` pass, forwarding `vis0View`, `vis1View`, `surfaceAuxView`, `velocityView`, and `cameraCut`. */
  resolveTaa(encoder: GPUCommandEncoder, input: Omit<TaaInput, 'velocity' | 'vis0' | 'vis1' | 'surfaceAux'> & { velocity?: GPUTextureView; vis0?: GPUTextureView | null; vis1?: GPUTextureView | null; surfaceAux?: GPUTextureView | null }, timing?: GPUComputePassTimestampWrites): GPUTextureView | null
  /** Interpolates a mid-frame via attached `taa.interpolateFrame` when `frameInterp` is enabled. */
  interpolateFrame(encoder: GPUCommandEncoder, input: Omit<FrameInterpInput, 'velocity' | 'depth'> & { velocity?: GPUTextureView; depth?: GPUTextureView }, timing?: GPUComputePassTimestampWrites): GPUTextureView | null
  /** Presents linear HDR `from` through attached `glow` pass with full look/motion-blur/DoF buffers. */
  presentGlow(encoder: GPUCommandEncoder, from: GlowSource, to: GPUTextureView, opts?: GlowPresentOptions): boolean
  /** Lazily initializes Cinema Photo Mode (`createPhotoMode`), accumulates supersampled Halton-64 frames, and optionally presents via attached `glow`. Zero VRAM until first call. */
  capturePhoto(options?: PhotoCaptureOptions): Promise<PhotoCaptureResult>
  /** Reads exact voxel `VisHit` directly from `vis0`/`vis1` at normalized UV `(u, v)` in `[0, 1]`. */
  pickVis0(u: number, v: number): Promise<VisHit | null>
  /** Sets the GPU hover-plane highlight target (`hoverUniform(hit)` in `march-shade.ts`); `null` disables. */
  setHoverHighlight(hit: VisHit | null): void
  /** Underlying `vis0` texture (`COPY_SRC` enabled) for direct picking or inspection. */
  readonly vis0Texture: GPUTexture | null
  /** Underlying `vis1` texture (`COPY_SRC` enabled) for direct picking or inspection. */
  readonly vis1Texture: GPUTexture | null
  /** Active split-reflection denoised history view when `reflRan` is true, else null. */
  readonly reflView?: GPUTextureView | null
  /** Active split-reflection target dimensions `[w, h]`. */
  readonly reflDims?: readonly [number, number]
  /** Effective road wetness (`max(rain, runoffFilm)`) uploaded to `g.weather.y` on the last draw. */
  readonly wetness?: number
  /** Active rain surface mode (`-1` simple/fastShade, `0` global wet puddles, `1` local runoff film). */
  readonly rainMode?: number
  /** Optional active `SdfSculpt` live clay preview list. */
  readonly sdfSculpt: SdfSculpt | null
  /** Attaches or clears an `SdfSculpt` live clay preview rendered lazily over the scene when `count > 0`. */
  setSdfSculpt(sculpt: SdfSculpt | null): void
  /** Active deferred world decal system (lazy-allocated on demand; null until created or attached). */
  readonly decalSystem: DecalSystem | null
  /** Lazily initializes and returns the deferred world decal system (0 VRAM on phones until used). */
  ensureDecalSystem(capacity?: number): Promise<DecalSystem>
  /** Attaches or detaches an external `DecalSystem` applied over `vis0`/`vis1`. */
  setDecalSystem(system: DecalSystem | null): void
  /** Convenience helper: ensures `decalSystem` exists and stamps a world decal. */
  stampDecal(input: WorldDecalInput): Promise<number>
  /** Attached `Rewind` controller whose active time bubbles draw over the scene when `bubbles.count > 0`. */
  readonly timeBubbles: Rewind | null
  /** Attaches or detaches the `Rewind` time-bubble overlay hook. */
  setTimeBubbles(rewind: Rewind | null): void
  /** Attached `FroxelFogPass` for volumetric fog wake/orographic forwarding. */
  readonly froxelFog: FroxelFogPass | null
  /** Current orographic SF fog configuration forwarded into `FroxelFogPass.update`. */
  readonly orographicFog: FroxelOrographicParams | null
  /** Forwards a vehicle/explosion/eddy fog wake into the attached `FroxelFogPass` (returns slot index or `-1`). */
  pushFogWake(wake: FroxelWakeInput): number
  /** Sets or clears orographic coastal fog modulation parameters. */
  setOrographicFog(params: FroxelOrographicParams | null): void
  /** Updates attached `FroxelFogPass` merging stored `orographicFog` parameters. */
  updateFroxelFog(encoder: GPUCommandEncoder, params: Omit<FroxelFogUpdateParams, 'orographic'> & { orographic?: FroxelOrographicParams }): boolean
  /** Active 2-level GPU Voxel BVH for dynamic bodies (lazy; 0 VRAM until initialized or attached). */
  readonly voxelBvh: VoxelBvh | null
  /** Persistent bind group of the active `VoxelBvh`, or null when inactive. */
  readonly voxelBvhBindGroup: GPUBindGroup | null
  /** Lazily allocates a `VoxelBvh` on this device (0 VRAM on phones when disabled). */
  initVoxelBvh(options?: VoxelBvhOptions): VoxelBvh
  /** Attaches or clears an external `VoxelBvh`. */
  setVoxelBvh(bvh: VoxelBvh | null): void
  /** Raytraced tile-binned Dynamic SBV renderer (Phase 4A `#1776`), or null until one is attached or made. */
  readonly dynamicSbv: DynamicSbvRenderer | null
  /** Lazily initializes an owned `DynamicSbvRenderer` (null once the march is destroyed). */
  ensureDynamicSbv(options?: DynamicSbvRendererOptions): Promise<DynamicSbvRenderer | null>
  /** Attaches or clears an external `DynamicSbvRenderer`. */
  setDynamicSbv(sbv: DynamicSbvRenderer | null): void
  /** Live 3D clipmap `WorldVoxelizer` (exposes `addNeon`, `addHeadlight`, `addBlast`, `addSkylineQuadrants`, `clearEmitters`). */
  readonly voxelizer: WorldVoxelizer | null
  /** Sets the active skyscraper YouTube/video quadrant radiance feed for GI and live video gobo updates. */
  setSkylineRadiance(feed: SkylineRadianceFeed | null): void
  /** Projects the active (or passed) skyline radiance feed into `localLights.clustered` video area lights & gobo atlas. */
  syncSkylineLights(feed?: SkylineRadianceFeed | null): number
  /** Whether animated shallow-water & Bay wave caustics shading is enabled (off by default on phones). */
  readonly waterCausticsEnabled: boolean
  /** Enables, configures, or disables `WATER_CAUSTICS_WGSL` shading (lazy uniform alloc + WGSL `override` gating). */
  setWaterCaustics(opts: WaterCausticsOptions | boolean | null): void
  /**
   * Has the view just recorded with `draw` pass the leaves `veil` holds (tree-veil.ts, #2647). Ask after `draw` and
   * before its submit, on every frame whose picture gets the tree meshes: the next view starts with no veil. False when
   * the veil was not bound in time for that view (its first frame), and the meshes must then stay out of it too.
   * Null unbinds, and has to come before the veil is destroyed.
   */
  setTreeVeil(veil: TreeVeil | null): boolean
  /** Active auxiliary camera / portal render target descriptors. */
  readonly portalTargets: readonly PortalRenderTarget[]
  /** Registers or clears auxiliary camera / portal render targets. */
  setPortalTargets(targets: readonly PortalRenderTarget[] | null): void
  /** Renders an auxiliary camera, mirror, or portal view without disturbing main-camera temporal history or buffer-QA state. Submit in its own command submission so shared uniforms do not alias. */
  renderAuxView(encoder: GPUCommandEncoder, to: Target, view: View, flags?: number, time?: number, options?: AuxViewOptions): void
  /** Reads back linear scene color, `surfaceAux`, `velocityView`, and packed `vis0` via `buffer-qa.ts` (`captureBufferFrame`). */
  captureBuffers(options?: BufferCaptureOptions): Promise<BufferFrame>
  /** Updates the tiered (64/128/256) HDR environment reflection cubemap around `worldPos` (lifted +12 fine cells = +1.2 m). Returns null in darkroom studio or when unavailable. */
  updateEnvProbe(
    encoder: GPUCommandEncoder,
    worldPos: readonly [number, number, number],
    opts?: { cameraCut?: boolean; fog?: number; shadows?: boolean; podiumDarkroom?: boolean; timing?: GPUComputePassTimestampWrites },
  ): { readonly texture: GPUTextureView; readonly sampler: GPUSampler; readonly maxMip: number; readonly stats: EnvProbeStats } | null
  /** Current HDR environment reflection cubemap stats, or null if unavailable. */
  readonly envProbeStats: EnvProbeStats | null
  /** Forces a synchronous 6-face warmup on the next env probe update. */
  invalidateEnvProbe(): void
  /**
   * Rebuilds the environment probe at a new face size (64/128/256). The new probe is swapped in at the start
   * of the next `updateEnvProbe` and warms all 6 faces; the old one is destroyed once queued GPU work drains.
   * Resolves to the size in use afterwards (unchanged when no probe is available).
   */
  setEnvProbeSize(size: EnvProbeSize): Promise<EnvProbeSize | null>
  /** Starts asynchronous background compilation of deferred non-Frame-1 pipelines (idempotent). */
  warmSecondary(): void
  /**
   * Returns individual async warmup steps for deferred non-Frame-1 pipelines so callers can pace them
   * one slice per rAF + delay on WebKit/phones instead of queuing 12+ Metal compiles at once (#903).
   */
  warmSecondarySteps(): readonly (() => Promise<void>)[]
}

export interface MarcherOptions {
  readonly qualityTier?: QualityTier
  /** Env-probe cubemap face size; defaults to 64 (the phone tier). */
  readonly envProbeSize?: EnvProbeSize
  /** Faces traced per frame in steady state (1..6, default 1). */
  readonly envProbeFacesPerFrame?: number
  /** Lightweight `march-shade` fast-path for integrated GPUs (#811); defaults to `BUDGET.fastShade`. */
  readonly fastShade?: boolean
  readonly autotile?: boolean
  readonly gtao?: boolean
  readonly gi?: boolean
  readonly sparseVis?: boolean
  readonly splitRefl?: boolean
  readonly csSurfaceHalfGbuf?: boolean
  readonly tileLists?: boolean
  readonly taaMeta?: boolean
  /**
   * When true, `marcher()` awaits only the critical Frame-1 pipeline set (`march-vis` plain,
   * `march-shade` plain, and `sun`), leaving beam, sparse-vis, mirrors, GTAO, half-res G-buffer,
   * velocity patch, split reflections/env probe, and voxelizer for `warmSecondary()`.
   */
  readonly deferNonCritical?: boolean
  /** Whether a window's reflection is traced in the shade when the split pass has none; without it a window mirrors the sky (a phone's default). */
  readonly inlineRefl?: boolean
  /**
   * For a page with one view that opens in a known light (with `deferNonCritical` and `bootMirrors`): boots exactly the
   * form its frames draw, handed over to the far model, by night with `eagerNight`. Nothing is compiled ahead after
   * that: what a frame asks for is compiled when it does, and the boot form stands in.
   */
  readonly oneForm?: boolean
  /** True when booting directly into Studio Podium mode (compiles `march-vis-podium` eagerly). */
  readonly podium?: boolean
  /** Keep GTAO awaited at boot even when `deferNonCritical` is true. */
  readonly eagerGtao?: boolean
  /** Keep `WorldVoxelizer` + the half G-buffer's pipeline awaited at boot even when `deferNonCritical` is true. */
  readonly eagerGi?: boolean
  /** Keep the half G-buffer's pipeline awaited at boot for explicit `?restir=1` even when `deferNonCritical` is true. */
  readonly eagerRestir?: boolean
  /** Keep night split-reflection & env-probe pipelines awaited when starting at dusk/night. */
  readonly eagerNight?: boolean
  /** Exercise the submerged view offscreen before handing over a world with a sea. */
  readonly warmUnderwater?: boolean
  /** True on phone / constrained mobile form-factors: compiles out Track C shader blocks & foliage warp (#1594). */
  readonly phone?: boolean
  /** Optional explicit overrides for Track C WGSL compile-time constants (#1594, #1600). */
  readonly brickSurface?: boolean
  readonly groundTrails?: boolean
  readonly foliageShade?: boolean
  readonly foliageWarp?: boolean
  readonly upperWindow?: boolean
  readonly layeredAsphalt?: boolean
  readonly farWalls?: boolean
  readonly detailedRain?: boolean
  /** When true with `deferNonCritical`, compile the mirrors-enabled `march-shade` pipeline directly at boot instead of a throwaway non-mirrors variant (#1796). */
  readonly bootMirrors?: boolean
  /** Hint that 3D frustum-clustered local lights will be attached during boot so night prewarm targets `USE_CLUSTER_LIGHTS=1` and skips the brute-force non-clustered night permutation (#1796). */
  readonly clusterExpected?: boolean
  /** Hint that ReSTIR-DI will be attached during boot so night prewarm targets `USE_RESTIR=1` instead of compiling the non-ReSTIR `LOCAL_OCCLUDE=1` raymarch variant (#1796). */
  readonly restirExpected?: boolean
}

export interface Moon {
  readonly sun: readonly [number, number, number]
  readonly disc: -1 | 0 | 1
  readonly light: number
  /** Visibility of the moon disc and water glint (0..1, default 1); fades in once day reaches 0 (#407). */
  readonly fade?: number
}

export interface Beacon { at: readonly [number, number, number]; night: readonly number[]; /** How far from its middle it reaches, m. */ reach: number }

/** A neon blade sign's light emitter (world cells, converted to anchor-relative on upload, #429). */
export interface NeonLight {
  readonly from: readonly [number, number, number]
  readonly span: number
  readonly range: number
  readonly dHalf: number
  readonly cyan: readonly [number, number, number]
  readonly red: readonly [number, number, number]
  readonly mask: number
  readonly letters: number
  readonly top: readonly [number, number, number]
  readonly topPower: number
}

export interface Air { haze: number; clouds: number; sky?: { zenith: readonly [number, number, number]; horizon: readonly [number, number, number] } }

export interface TargetAux {
  panes: GPUTexture
  panesView: GPUTextureView
  velocity: GPUTexture
  velocityView: GPUTextureView
  visNormal: GPUTexture
  visNormalView: GPUTextureView
}
