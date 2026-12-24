// Standalone Voxel-Native Global Illumination Engine (#165 — Moonshot 3A).
//
// Combines a 3-cascade nested toroidal 3D clipmap radiance cache (with 6-face directional
// mip-0 radiance for zero thin-wall light leaking + 3-level mip pyramids for empty-space
// skipping and Voxel Cone Tracing) with a full Temporal + 3-pass Edge-Stopping A-trous
// Wavelet SVGF denoiser.
//
// Pipeline:
//   1. `cs_inject_radiance` (@workgroup_size(8, 8, 1)):
//      Injects direct sunlit surface radiance (explicit sun visibility or voxel shadow DDA),
//      HDR emissives, and energy-conserving previous-frame multi-bounce indirect radiance
//      (feedback <= 0.65, clamped) into each toroidal clipmap cascade.
//   2. `cs_mip_radiance` (@workgroup_size(4, 4, 4)):
//      Builds 2x2x2 volumetric mip chains (64x32x64 -> 32x16x32 -> 16x8x16) of premultiplied
//      radiance (.rgb) and opacity (.a) for hierarchical DDA skipping and Voxel Cone Tracing.
//   3. `cs_trace_gi` (@workgroup_size(8, 8)):
//      Screen-space 1-spp/2-spp cosine-weighted hemisphere bounce (R2 + IGN blue noise,
//      hierarchical 3-cascade mip-skip DDA) OR 5-cone diffuse Voxel Cone Tracing, operating
//      strictly inside the active `renderSize` sub-rect of persistent `maxSize` buffers.
//   4. `cs_svgf_temporal` + 3x `cs_svgf_atrous` (@workgroup_size(8, 8)):
//      Bilateral 2x2 velocity reprojection with normal & linear-depth disocclusion rejection,
//      1st/2nd luminance moments + spatial 3x3 variance fallback (N < 4), and 5x5 B3-spline
//      edge-stopping wavelet filtering (step = 1, 2, 4) preserving 90-degree voxel corners.
import { FAR, NEAR, shader } from '../probe/gpu.ts'
import { giStride, lightBudget } from './light-budget.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'
export { giBindings, GI_WGSL, giSpecularBindings, GI_SPECULAR_WGSL, RADIANCE_AT_WGSL } from './gi/sample.ts'
export { GI_CLIPMAP_DDA_WGSL } from './gi/clipmap.ts'
import { INJECT_WGSL } from './gi/inject.ts'
import { DEMAND_MARK_WGSL, DEMAND_STATE_WORDS, DEMAND_COMPACT_WGSL, DEMAND_FINALIZE_WGSL, DEMAND_CLEAR_WGSL } from './gi/demand.ts'
import { MIP_WGSL, TEMPORAL_WGSL, ATROUS_WGSL, buildLampTemporalWgsl, buildLampAtrousWgsl } from './gi/filters.ts'
import { TRACE_WGSL } from './gi/trace.ts'

export type Vec3 = readonly [number, number, number]

/** Number of nested toroidal clipmap cascades (fine, medium, coarse). */
export const GI_CASCADE_COUNT = 3
/** Number of mip levels per cascade (e.g. 64x32x64 -> 32x16x32 -> 16x8x16). */
export const GI_MIP_COUNT = 3
/** Default toroidal voxel grid dimensions per cascade. */
export const GI_DEFAULT_CASCADE_SIZE = [64, 32, 64] as const
/** Default cascade voxel sizes in Voxelwright cells (1 cell = 0.1 m): 0.8 m, 3.2 m, 12.8 m. */
export const GI_DEFAULT_VOXEL_CELLS = [8, 32, 128] as const

/** Trace mode 0: stochastic cosine-weighted hemisphere bounce + SVGF denoiser. */
export const GI_MODE_STOCHASTIC = 0
/** Trace mode 1: 5-cone diffuse Voxel Cone Tracing. */
export const GI_MODE_VCT = 1

/** Normal texture encoding: 0 = signed world-space normals in [-1, 1] (rgba16float). */
export const GI_NORMAL_SIGNED = 0
/** Normal texture encoding: 1 = unorm-packed world normals in [0, 1] (n * 2 - 1). */
export const GI_NORMAL_UNORM = 1

/** Default per-frame budget of cascade voxels that may trace gather rays under demand activation. */
export const GI_MAX_ACTIVE_CELLS = 16_384

export type GiTraceMode = 0 | 1
export type GiNormalEncoding = 0 | 1

/** Pluggable 3D voxel occupancy, albedo, and emissive source for `inject()`. */
export interface VoxelGridSource {
  /** 3D texture (rgba8unorm or rgba16float): rgb = linear albedo [0,1], a = opacity [0,1]. */
  albedoOpacity: GPUTextureView
  /**
   * 3D texture (rgba16float): rgb = linear HDR emissive radiance;
   * a >= 0 = explicit direct sun visibility [0,1] (e.g. from SunMaps),
   * a < 0 = trace direct sun shadow ray automatically through `albedoOpacity`.
   */
  emissiveSun: GPUTextureView
  /** Grid dimensions `[nx, ny, nz]` of the source 3D textures. */
  size: readonly [number, number, number]
  /** Minimum world-space corner `[x, y, z]` of texel `(0,0,0)` in Voxelwright cells (1 cell = 0.1 m). */
  originCells: Vec3
  /** Size of one source voxel in Voxelwright cells (e.g. `8` for `0.8 m`). */
  voxelCells: number
}

/** Camera pose and projection matching `engine/probe/gpu.ts` and `engine/page/march.ts`. */
export interface VoxelGICamera {
  eye: Vec3
  forward: Vec3
  right: Vec3
  up: Vec3
  tanHalf: number
  aspect: number
  /** Near plane in Voxelwright cells (default `NEAR = 1.0`). */
  near?: number
  /** Far plane in Voxelwright cells (default `FAR = 100000.0`). */
  far?: number
}

/** Analytical sky / ambient hemisphere colors for rays escaping Cascade 2. */
export interface VoxelGISky {
  /** Sky radiance at zenith (linear HDR). */
  zenith: Vec3
  /** Sky radiance at horizon (linear HDR). */
  horizon: Vec3
  /** Lower-hemisphere ground bounce radiance (linear HDR). */
  ground?: Vec3
  /** Optional subtle solar aureole strength along `sunDir` (default `0.0`). */
  sunGlow?: number
}

/** This frame's scene depth, from which `inject()` finds the cascade voxels worth gather rays. */
export interface VoxelGIDepthSource {
  /** Scene depth (reversed-Z `depth32float` or `r32float`, 1 = near, 0 = sky/infinity; active `renderSize` sub-rect). */
  depth: GPUTextureView
  /** Active rendered pixels `[width, height]` inside `depth`. */
  renderSize: readonly [number, number]
  /** The camera that drew `depth`. */
  camera: VoxelGICamera
  /** Pixels between marked screen samples (`1..16`, default `8`; the sample moves inside its tile every frame). */
  stride?: number
}

export interface VoxelGIInjectInput {
  /** Camera position in Voxelwright cells (anchors the 3 nested toroidal clipmaps). */
  cameraPosCells: Vec3
  /** Shared world-space voxel source (used for all cascades unless `cascadeSources` is provided). */
  source?: VoxelGridSource
  /** Optional per-cascade voxel sources `[cascade0, cascade1, cascade2]` (e.g. Wave 3 64-tree voxelizer). */
  cascadeSources?: readonly [VoxelGridSource, VoxelGridSource, VoxelGridSource]
  /** Unit direction toward the sun (Y-up world space). */
  sunDir: Vec3
  /** Direct sun light color/strength (linear HDR, pre-normalized by 1/PI matching march.ts). */
  sunIrradiance: Vec3
  /** Sky radiance used when multi-bounce gather rays escape all 3 cascades. */
  sky: VoxelGISky
  /** Optional multi-bounce feedback factor override (default from options, `0.65`, clamped `[0, 0.85]`). */
  bounceFeedback?: number
  /** Optional incremental toroidal slice stride (`1` = update all voxels every call, `2`/`4` = amortize existing slices). */
  amortizeStride?: number
  /** Optional temporal EMA blend for multi-bounce gather in `(0, 1]` (default `0.55`). */
  gatherTemporalAlpha?: number
  /** Number of multi-bounce gather rays per exposed face (`4..16`, default `12`). */
  gatherRays?: number
  /** Force full cascade refresh without reading previous radiance history. */
  reset?: boolean
  /**
   * This frame's depth for demand activation: only visible cascade voxels (and a slow background
   * share of the rest) trace gather rays. Overrides `setDepthSource()`; `null` forces a full update.
   */
  demand?: VoxelGIDepthSource | null
}

/**
 * ReSTIR's raw diffuse light, denoised in the same passes as the GI but in its own layer (#2646, slice R3a). It is
 * irradiance with no albedo, and stays apart: the shade scales the GI by gains the lamps never get.
 */
export interface VoxelGILampInput {
  /** `RestirDispatchInput.scratchA` after a `rawOutputs` dispatch. Overwritten: the first wavelet pass writes here. */
  readonly diffuse: GPUTextureView
  /** `scratchB` of the same dispatch, read for its alpha: 0 drops the pixel's history. */
  readonly specular: GPUTextureView
  /** Where the denoised light goes: `rgba16float` with `STORAGE_BINDING`, at least `renderSize`. */
  readonly output: GPUTextureView
  /** The new frame's share of the blend, `0..1`. */
  readonly alpha: number
  /** Drop the lamps' history. The GI's own `reset` leaves it alone. */
  readonly reset?: boolean
}

export interface VoxelGITraceInput {
  /** Current frame depth (reversed-Z `depth32float` or `r32float`, 1 = near, 0 = sky/infinity; active `renderSize` sub-rect). */
  depth: GPUTextureView
  /** Current frame world-space normal texture (active `renderSize` sub-rect). */
  normal: GPUTextureView
  /** Current frame screen-space UV motion vectors (`rg16float`, `prevUV - curUV`, matching `taa.ts`). */
  velocity: GPUTextureView
  /** Active rendered pixels `[width, height]` inside `depth` / `normal` / `velocity`. */
  renderSize: readonly [number, number]
  /** Allocated dimensions `[width, height]` of `depth` / `normal` / `velocity` (defaults to `renderSize`). */
  allocSize?: readonly [number, number]
  /** Current camera pose & projection. */
  camera: VoxelGICamera
  /** Unit direction toward the sun (for sky evaluation on escaped rays). */
  sunDir: Vec3
  /** Sky colors for rays escaping Cascade 2. */
  sky: VoxelGISky
  /** Trace mode: `0` = stochastic cosine bounce + SVGF (default), `1` = 5-cone diffuse VCT. */
  mode?: GiTraceMode
  /** Samples per pixel in stochastic mode (`1` or `2`, default `1`). */
  spp?: 1 | 2
  /** Normal texture encoding (`0` = signed `[-1, 1]`, `1` = unorm `[0, 1]`, default `0`). */
  normalEncoding?: GiNormalEncoding
  /** Override number of à-trous wavelet passes (`0..3`, default from options = `3`). */
  atrousPasses?: number
  /** Optional surface plane-ID source texture (`march.halfMatView`, reads `.a` channel as 8-bit `visSurfTag`). */
  surfTag?: GPUTextureView | null
  /** Indirect output multiplier (default `1.0`). */
  indirectScale?: number
  /** Hard temporal history reset on teleport, camera cut, or scene switch. */
  reset?: boolean
  /** Optional Render Graph transient texture overriding `rawGiTex` (and `atrousTex[1]` when `atrousPasses !== 2`) for VRAM aliasing (#1495). */
  scratchRaw?: { readonly texture: GPUTexture; readonly view: GPUTextureView }
  /** Optional Render Graph transient texture overriding `atrousTex[1]` for VRAM aliasing (#1495). */
  scratchAtrous?: { readonly texture: GPUTexture; readonly view: GPUTextureView }
  /** ReSTIR's raw light to denoise alongside. Needs `lampsReady`; at least two wavelet passes then run. */
  lamps?: VoxelGILampInput
}

/** `denoiseLamps`: a frame whose GI is off or shed, but whose lamps still need the denoiser. */
export type VoxelGILampFrame = Pick<VoxelGITraceInput, 'depth' | 'normal' | 'velocity' | 'renderSize' | 'allocSize' | 'camera' | 'normalEncoding' | 'surfTag' | 'scratchAtrous'> & {
  /** Any all-zero view, of any size: the GI that was not traced. */
  readonly zeroGi: GPUTextureView
  readonly lamps: VoxelGILampInput
}

export interface VoxelGIOptions {
  /** Persistent screen-space texture capacity `[width, height]` (default `[1280, 720]`). */
  maxSize?: readonly [number, number]
  /** Power-of-two toroidal voxel grid size per cascade `[x, y, z]` (default `[64, 32, 64]`). */
  cascadeSize?: readonly [number, number, number]
  /** Voxel size in Voxelwright cells (1 cell = 0.1 m) per cascade (default `[8, 32, 128]`). */
  cascadeVoxelCells?: readonly [number, number, number]
  /** Multi-bounce indirect feedback factor in `[0, 0.85]` (default `0.65`). */
  bounceFeedback?: number
  /** Maximum finite radiance clamped in the clipmap cache (default `64.0`). */
  maxRadiance?: number
  /** Maximum physical diffuse albedo clamped during injection (default `0.90`). */
  maxAlbedo?: number
  /** Number of à-trous edge-stopping wavelet iterations (`0..3`, default `3` with steps `1, 2, 4`). */
  atrousPasses?: number
  /** SVGF depth edge-stopping sigma (default `1.5`). */
  sigmaZ?: number
  /** SVGF luminance-variance edge-stopping sigma (default `4.0`). */
  sigmaL?: number
  /** SVGF normal edge-stopping exponent (default `64.0`). */
  normalPower?: number
  /** Maximum SVGF temporal history length in frames (default `32.0`). */
  maxHistory?: number
  /** Allow demand activation when a depth source is given (default `true`; `?gi_demand=0` forces it off). */
  demand?: boolean
  /** Per-frame budget of voxels that trace gather rays under demand (default `GI_MAX_ACTIVE_CELLS`). */
  maxActiveCells?: number
  /** Share of unseen exposed voxels refreshed each time their slice comes up (`0..1`, default `0.125`). */
  demandBackgroundRate?: number
  /** Skip full-size private `rawGiTex`/`atrousTex[1]` allocations when Render Graph provides aliased scratch views (#1495). */
  skipPrivateScratch?: boolean
}

/** Counters from the most recent demand-activated `inject()`, read back from the GPU. */
export interface VoxelGIDemandStats {
  /** Whether demand activation is allowed on this pass at all. */
  readonly enabled: boolean
  /** Whether the most recent `inject()` ran demand-activated (false = full update). */
  readonly lastInjectDemand: boolean
  /** `inject()` calls that ran demand-activated. */
  readonly demandInjects: number
  /** Per-frame budget of voxels that may trace gather rays. */
  readonly budget: number
  /** All voxels in the three cascades. */
  readonly totalCells: number
  /** Voxels that traced gather rays. */
  readonly activeCells: number
  /** `activeCells` per cascade. */
  readonly activeCellsPerCascade: readonly [number, number, number]
  /** Solid exposed voxels the depth buffer marked. */
  readonly visibleCells: number
  /** Unseen voxels that got the background refresh. */
  readonly backgroundCells: number
  /** Voxels wanting rays before the budget (above `budget` means the frame was thinned). */
  readonly wantedCells: number
  /** Voxels a full update would have gathered for on the same frame (solid, exposed, slice due). */
  readonly fullUpdateCells: number
}

/**
 * GPU timestamps for `inject()`. On a demand-activated frame the `inject` and `all` end writes are
 * skipped (their begin still lands), because a range that holds the demand passes lost the device on
 * Chrome's Metal backend; time `mip` on those frames.
 */
export interface VoxelGIInjectTiming {
  /** Timestamp writes spanning Pass 1 (`cs_inject_radiance`) across the active cascades. */
  inject?: GPUComputePassTimestampWrites
  /** Timestamp writes spanning Pass 2 (`cs_mip_radiance`) across the active cascades. */
  mip?: GPUComputePassTimestampWrites
  /** Timestamp writes spanning both Pass 1 + Pass 2 end-to-end. */
  all?: GPUComputePassTimestampWrites
}

export interface VoxelGITraceTiming {
  /** Timestamp writes for Pass 3 (`cs_trace_gi`). */
  trace?: GPUComputePassTimestampWrites
  /** Timestamp writes for Pass 4a (`cs_svgf_temporal`). */
  temporal?: GPUComputePassTimestampWrites
  /** Timestamp writes spanning all Pass 4b (`cs_svgf_atrous`) iterations. */
  atrous?: GPUComputePassTimestampWrites
}

export interface VoxelGIStats {
  /** Number of screen-space texture reallocations (always 0 while `renderSize <= maxSize`). */
  readonly reallocs: number
  /** Total `traceAndDenoise()` calls since creation. */
  readonly frames: number
  /** Total `inject()` calls since creation. */
  readonly injectCalls: number
  /** Total temporal history resets. */
  readonly resets: number
  /** Whether SVGF temporal history is currently valid. */
  readonly historyValid: boolean
  /** Persistent screen-space texture capacity `[width, height]`. */
  readonly capacity: readonly [number, number]
  /** Most recent active `renderSize` `[width, height]`. */
  readonly renderSize: readonly [number, number]
  /** Toroidal voxel grid dimensions `[x, y, z]` per cascade. */
  readonly cascadeSize: readonly [number, number, number]
  /** Cascade voxel sizes `[c0, c1, c2]` in Voxelwright cells. */
  readonly cascadeVoxelCells: readonly [number, number, number]
  /** Current world-voxel anchor origin for each cascade. */
  readonly cascadeOrigins: readonly [Vec3, Vec3, Vec3]
  /** Most recent trace mode (`0` = stochastic, `1` = 5-cone VCT). */
  readonly mode: GiTraceMode
  /** Demand activation counters as of the last `readDemandStats()`. */
  readonly demand: VoxelGIDemandStats
}

export interface VoxelGIPass {
  /** Runs Pass 1 (`cs_inject_radiance`) and Pass 2 (`cs_mip_radiance`) on the cascades due this call. */
  inject(encoder: GPUCommandEncoder, input: VoxelGIInjectInput, timing?: VoxelGIInjectTiming): void
  /** Whether the cascades hold light: a frame may trace them as an earlier `inject` left them (turns.ts). */
  readonly lit: boolean
  /** Runs Pass 3 (`cs_trace_gi`) and Pass 4 (`cs_svgf_temporal` + `cs_svgf_atrous`), returning `giView`. */
  traceAndDenoise(encoder: GPUCommandEncoder, input: VoxelGITraceInput, timing?: VoxelGITraceTiming): GPUTextureView
  /** Compiles the two filters that also carry ReSTIR's light. Resolves to `lampsReady`. */
  ensureLamps(): Promise<boolean>
  readonly lampsReady: boolean
  /** Pass 4 alone, for the lamps, with no trace and zero GI. The next `traceAndDenoise` starts its GI history anew. */
  denoiseLamps(encoder: GPUCommandEncoder, input: VoxelGILampFrame): void
  /**
   * Sets (or clears with `null`) the depth source `inject()` uses for demand activation. The object is
   * read on every `inject()`, so the caller may keep one and update its fields. With none set, and no
   * `demand` on the inject input, every `inject()` is the full update.
   */
  setDepthSource(source: VoxelGIDepthSource | null): void
  /** Reads the demand counters of the most recent demand-activated `inject()` back from the GPU. */
  readDemandStats(): Promise<VoxelGIDemandStats>
  /** Invalidates both clipmap multi-bounce history and SVGF temporal history. */
  reset(): void
  /** Returns allocation, frame, and cascade anchor diagnostics. */
  stats(): VoxelGIStats
  /** Destroys all GPU resources owned by this GI pass. */
  destroy(): void
  /** Latest denoised indirect GI output view (`rgba16float`, `.rgb` = indirect light, `.a` = variance/skyVis). */
  readonly giView: GPUTextureView
  /** Underlying `GPUTexture` of `giView`. */
  readonly giTexture: GPUTexture
  /** Latest raw pre-SVGF traced GI view (`rgba16float`, `.rgb` = noisy indirect, `.a` = hitDist/skyVis). */
  readonly rawGiView: GPUTextureView
  /** Underlying `GPUTexture` of `rawGiView`. */
  readonly rawGiTexture: GPUTexture
  /** Current 3D clipmap radiance pyramid views `[cascade0, cascade1, cascade2]` (3 mips each). */
  readonly cascadeViews: readonly [GPUTextureView, GPUTextureView, GPUTextureView]
  /** Underlying 3D `GPUTexture`s of `cascadeViews`. */
  readonly cascadeTextures: readonly [GPUTexture, GPUTexture, GPUTexture]
  /** Linear clamp-to-edge sampler paired with `GI_WGSL`. */
  readonly linearSampler: GPUSampler
  /** Linear repeat sampler for `cascadeViews`, paired with `GI_SPECULAR_WGSL` (`giSpecSampler`). */
  readonly cascadeSampler: GPUSampler
  /** Uniform buffer for `GI_SPECULAR_WGSL` (`giSpec`), rewritten by every `inject()`. */
  readonly specularParams: GPUBuffer
}

// ── Uniform sizes & helpers ──────────────────────────────────────────────────

const INJECT_UBO_BYTES = 240
const MIP_UBO_BYTES = 32
const TRACE_UBO_BYTES = 256
const TEMPORAL_UBO_BYTES = 144
const ATROUS_UBO_BYTES = 48
const FACE_WORDS_PER_VOXEL = 9
const MARK_UBO_BYTES = 160
const SPECULAR_UBO_BYTES = 144
const DEMAND_STATS_WORDS = 8
const DEMAND_URL_OFF = new URLSearchParams(globalThis.location?.search ?? '').get('gi_demand') === '0'
const ATROUS_STEPS = [1, 2, 4] as const

function isPow2(n: number): boolean {
  return Number.isInteger(n) && n >= 8 && (n & (n - 1)) === 0
}

function unitVec3(v: Vec3): [number, number, number] {
  const l = Math.hypot(v[0], v[1], v[2])
  if (l < 1e-8) return [0, 1, 0]
  return [v[0] / l, v[1] / l, v[2] / l]
}

function snapAnchor(camCoord: number, voxelCells: number, dim: number): number {
  const half = dim * 0.5
  const raw = camCoord / voxelCells - half
  return Math.floor(raw / 4) * 4
}

/**
 * Creates Voxelwright's standalone Voxel-Native Global Illumination & SVGF denoiser pipeline.
 *
 * Pre-allocates all 3D toroidal clipmap textures (3 cascades x 3 mips, ping-ponged for
 * hazard-free multi-bounce feedback), 6-face directional radiance buffers, and screen-space
 * SVGF textures up to `maxSize` so dynamic resolution changes (`renderSize <= maxSize`)
 * perform zero GPU reallocations and zero per-frame JS heap allocations.
 */
export async function createVoxelGI(
  device: GPUDevice,
  options: VoxelGIOptions = {},
): Promise<VoxelGIPass> {
  const SCREEN_TEX_USAGE =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC
  const CASCADE_TEX_USAGE =
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.COPY_SRC |
    GPUTextureUsage.COPY_DST
  const cascadeSize: readonly [number, number, number] = options.cascadeSize ?? GI_DEFAULT_CASCADE_SIZE
  const cascadeVoxelCells: readonly [number, number, number] = options.cascadeVoxelCells ?? GI_DEFAULT_VOXEL_CELLS
  if (!isPow2(cascadeSize[0]) || !isPow2(cascadeSize[1]) || !isPow2(cascadeSize[2])) {
    throw new Error(`createVoxelGI: cascadeSize must be powers of two >= 8, got [${cascadeSize.join(', ')}]`)
  }
  const [dimX, dimY, dimZ] = cascadeSize
  const defaultFeedback = Math.max(0, Math.min(0.85, options.bounceFeedback ?? 0.65))
  const maxRadiance = Math.max(1, Math.min(65000, options.maxRadiance ?? 64))
  const maxAlbedo = Math.max(0.05, Math.min(0.95, options.maxAlbedo ?? 0.90))
  const defaultAtrousPasses = Math.max(0, Math.min(3, Math.round(options.atrousPasses ?? 3)))
  const sigmaZ = Math.max(0.05, options.sigmaZ ?? 1.5)
  const sigmaL = Math.max(0.1, options.sigmaL ?? 4.0)
  const normalPower = Math.max(1, options.normalPower ?? 64.0)
  const maxHistory = Math.max(1, Math.min(64, options.maxHistory ?? 32.0))

  // Demand activation: a per-frame budget of voxels that trace gather rays, found from the depth buffer.
  // The worklist packs a toroidal voxel into 10 bits an axis.
  const demandEnabled = options.demand !== false && !DEMAND_URL_OFF && Math.max(dimX, dimY, dimZ) <= 1024
  const demandBudget = Math.max(64, Math.min(65_536, Math.round(options.maxActiveCells ?? GI_MAX_ACTIVE_CELLS)))
  const demandCap = Math.ceil(demandBudget / 64) * 64
  const demandBackground = Math.max(0, Math.min(1, options.demandBackgroundRate ?? 0.125))
  const [injectMod, mipMod, traceMod, temporalMod, atrousMod, markMod, compactMod, finalizeMod, clearMod] = await Promise.all([
    shader(device, 'gi-inject', INJECT_WGSL),
    shader(device, 'gi-mip', MIP_WGSL),
    shader(device, 'gi-trace', TRACE_WGSL),
    shader(device, 'gi-svgf-temporal', TEMPORAL_WGSL),
    shader(device, 'gi-svgf-atrous', ATROUS_WGSL),
    shader(device, 'gi-demand-mark', DEMAND_MARK_WGSL),
    shader(device, 'gi-demand-compact', DEMAND_COMPACT_WGSL),
    shader(device, 'gi-demand-finalize', DEMAND_FINALIZE_WGSL),
    shader(device, 'gi-demand-clear', DEMAND_CLEAR_WGSL),
  ])

  // ── Explicit BindGroupLayouts ─────────────────────────────────────────────

  const injectLayout = device.createBindGroupLayout({
    label: 'gi-inject-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    ],
  })

  const markLayout = device.createBindGroupLayout({
    label: 'gi-demand-mark-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ],
  })

  const compactLayout = device.createBindGroupLayout({
    label: 'gi-demand-compact-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ],
  })

  const finalizeLayout = device.createBindGroupLayout({
    label: 'gi-demand-finalize-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const clearLayout = device.createBindGroupLayout({
    label: 'gi-demand-clear-layout',
    entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
  })

  const mipLayout = device.createBindGroupLayout({
    label: 'gi-mip-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ],
  })

  const traceLayout = device.createBindGroupLayout({
    label: 'gi-trace-layout',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    ],
  })

  const temporalEntries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    { binding: 8, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    { binding: 9, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    { binding: 10, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 12, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 13, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
  ]
  const temporalLayout = device.createBindGroupLayout({ label: 'gi-svgf-temporal-layout', entries: temporalEntries })

  const atrousEntries: GPUBindGroupLayoutEntry[] = [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
    { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
  ]
  const atrousLayout = device.createBindGroupLayout({ label: 'gi-svgf-atrous-layout', entries: atrousEntries })

  const giMeta = { warmPhase: 'first5m' as const, minTier: 'high' as const }
  const [injectPipe, mipPipe, tracePipe, temporalPipe, atrousPipe, worklistPipe, markPipe, compactPipe, finalizePipe, clearPipe] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'gi-inject',
      layout: device.createPipelineLayout({ bindGroupLayouts: [injectLayout] }),
      compute: { module: injectMod, entryPoint: 'cs_inject_radiance' },
    }, { ...giMeta, shaderId: 'gi-inject' }),
    createComputePipelineAsync(device, {
      label: 'gi-mip',
      layout: device.createPipelineLayout({ bindGroupLayouts: [mipLayout] }),
      compute: { module: mipMod, entryPoint: 'cs_mip_radiance' },
    }, { ...giMeta, shaderId: 'gi-mip' }),
    createComputePipelineAsync(device, {
      label: 'gi-trace',
      layout: device.createPipelineLayout({ bindGroupLayouts: [traceLayout] }),
      compute: { module: traceMod, entryPoint: 'cs_trace_gi' },
    }, { ...giMeta, shaderId: 'gi-trace' }),
    createComputePipelineAsync(device, {
      label: 'gi-svgf-temporal',
      layout: device.createPipelineLayout({ bindGroupLayouts: [temporalLayout] }),
      compute: { module: temporalMod, entryPoint: 'cs_svgf_temporal' },
    }, { ...giMeta, shaderId: 'gi-svgf-temporal' }),
    createComputePipelineAsync(device, {
      label: 'gi-svgf-atrous',
      layout: device.createPipelineLayout({ bindGroupLayouts: [atrousLayout] }),
      compute: { module: atrousMod, entryPoint: 'cs_svgf_atrous' },
    }, { ...giMeta, shaderId: 'gi-svgf-atrous' }),
    createComputePipelineAsync(device, {
      label: 'gi-inject-worklist',
      layout: device.createPipelineLayout({ bindGroupLayouts: [injectLayout] }),
      compute: { module: injectMod, entryPoint: 'cs_inject_worklist', constants: { GI_DEMAND_CAP: demandCap } },
    }, { ...giMeta, shaderId: 'gi-inject-worklist' }),
    createComputePipelineAsync(device, {
      label: 'gi-demand-mark',
      layout: device.createPipelineLayout({ bindGroupLayouts: [markLayout] }),
      compute: { module: markMod, entryPoint: 'cs_demand_mark' },
    }, { ...giMeta, shaderId: 'gi-demand-mark' }),
    createComputePipelineAsync(device, {
      label: 'gi-demand-compact',
      layout: device.createPipelineLayout({ bindGroupLayouts: [compactLayout] }),
      compute: {
        module: compactMod,
        entryPoint: 'cs_demand_compact',
        constants: { GI_DEMAND_CAP: demandCap, GI_DEMAND_BUDGET: demandBudget, GI_DEMAND_BACKGROUND: demandBackground },
      },
    }, { ...giMeta, shaderId: 'gi-demand-compact' }),
    createComputePipelineAsync(device, {
      label: 'gi-demand-finalize',
      layout: device.createPipelineLayout({ bindGroupLayouts: [finalizeLayout] }),
      compute: { module: finalizeMod, entryPoint: 'cs_demand_finalize', constants: { GI_DEMAND_CAP: demandCap } },
    }, { ...giMeta, shaderId: 'gi-demand-finalize' }),
    createComputePipelineAsync(device, {
      label: 'gi-demand-clear',
      layout: device.createPipelineLayout({ bindGroupLayouts: [clearLayout] }),
      compute: { module: clearMod, entryPoint: 'cs_demand_clear' },
    }, { ...giMeta, shaderId: 'gi-demand-clear' }),
  ])

  const repeatSampler = device.createSampler({
    label: 'gi-cascade-repeat',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    addressModeU: 'repeat',
    addressModeV: 'repeat',
    addressModeW: 'repeat',
  })

  const linearSampler = device.createSampler({
    label: 'gi-screen-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  // ── 3D Toroidal Clipmap Textures (2 ping-pong sets x 3 cascades x 3 mips) ─

  const makeCascadeSet = (setIdx: number): [GPUTexture, GPUTexture, GPUTexture] => [
    device.createTexture({ label: `gi-cas-${setIdx}-0`, size: [dimX, dimY, dimZ], dimension: '3d', mipLevelCount: GI_MIP_COUNT, format: 'rgba16float', usage: CASCADE_TEX_USAGE }),
    device.createTexture({ label: `gi-cas-${setIdx}-1`, size: [dimX, dimY, dimZ], dimension: '3d', mipLevelCount: GI_MIP_COUNT, format: 'rgba16float', usage: CASCADE_TEX_USAGE }),
    device.createTexture({ label: `gi-cas-${setIdx}-2`, size: [dimX, dimY, dimZ], dimension: '3d', mipLevelCount: GI_MIP_COUNT, format: 'rgba16float', usage: CASCADE_TEX_USAGE }),
  ]

  const casTex: [[GPUTexture, GPUTexture, GPUTexture], [GPUTexture, GPUTexture, GPUTexture]] = [
    makeCascadeSet(0),
    makeCascadeSet(1),
  ]

  const casFullViews: [[GPUTextureView, GPUTextureView, GPUTextureView], [GPUTextureView, GPUTextureView, GPUTextureView]] = [
    [casTex[0][0].createView({ dimension: '3d' }), casTex[0][1].createView({ dimension: '3d' }), casTex[0][2].createView({ dimension: '3d' })],
    [casTex[1][0].createView({ dimension: '3d' }), casTex[1][1].createView({ dimension: '3d' }), casTex[1][2].createView({ dimension: '3d' })],
  ]

  // Per-mip single-level views [setIdx][cascadeIdx][mipLevel] for cs_inject_radiance & cs_mip_radiance.
  const casMipViews: GPUTextureView[][][] = [0, 1].map((s) =>
    [0, 1, 2].map((c) =>
      [0, 1, 2].map((m) =>
        casTex[s][c].createView({ dimension: '3d', baseMipLevel: m, mipLevelCount: 1 }),
      ),
    ),
  )

  const voxelsPerCascade = dimX * dimY * dimZ
  const faceCascadeBytes = voxelsPerCascade * FACE_WORDS_PER_VOXEL * 4
  const faceBufBytes = GI_CASCADE_COUNT * faceCascadeBytes
  const faceUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
  const facesBuf: [GPUBuffer, GPUBuffer] = [
    device.createBuffer({ label: 'gi-faces-0', size: faceBufBytes, usage: faceUsage }),
    device.createBuffer({ label: 'gi-faces-1', size: faceBufBytes, usage: faceUsage }),
  ]

  // All consumers bind one ping-pong set. On the first skipped turn after a write, mirror
  // that cascade once so both sets agree until its next injection, including the cone mips.
  const copyMips = casTex.map(set => set.map(texture => [0, 1, 2].map(mipLevel => ({ texture, mipLevel }))))
  const copySizes = [0, 1, 2].map(m => [dimX >> m, dimY >> m, dimZ >> m] as const)
  const deferredZ = new Uint32Array(GI_CASCADE_COUNT * 2)
  const lastStride = new Uint8Array(GI_CASCADE_COUNT)

  // ── Uniform Buffers (separate per-pass buffers to avoid queue.writeBuffer clobber) ──

  const injectUbos: [GPUBuffer, GPUBuffer, GPUBuffer] = [0, 1, 2].map((c) =>
    device.createBuffer({ label: `gi-inject-ubo-${c}`, size: INJECT_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
  ) as [GPUBuffer, GPUBuffer, GPUBuffer]
  const injectRaw = new ArrayBuffer(INJECT_UBO_BYTES)
  const injectU32 = new Uint32Array(injectRaw)
  const injectI32 = new Int32Array(injectRaw)
  const injectF32 = new Float32Array(injectRaw)

  // ── Demand activation buffers ─────────────────────────────────────────────

  const totalCells = GI_CASCADE_COUNT * voxelsPerCascade
  const markWords = Math.ceil(totalCells / 32)
  const demandMarks = device.createBuffer({ label: 'gi-demand-marks', size: markWords * 4, usage: GPUBufferUsage.STORAGE })
  // cs_demand_clear: one word per thread, in a 2D grid so no dimension passes the 65,535-group limit.
  const clearGroups = Math.ceil(markWords / 64)
  const clearGroupsX = Math.min(clearGroups, 65_535)
  const clearGroupsY = Math.ceil(clearGroups / clearGroupsX)
  const demandState = device.createBuffer({ label: 'gi-demand-state', size: DEMAND_STATE_WORDS * 4, usage: GPUBufferUsage.STORAGE })
  // Three worklists of demandCap packed cells, then the three cell counts (padded to 16 bytes).
  const demandList = device.createBuffer({ label: 'gi-demand-list', size: (GI_CASCADE_COUNT * demandCap + 4) * 4, usage: GPUBufferUsage.STORAGE })
  const demandStatsBuf = device.createBuffer({ label: 'gi-demand-stats', size: DEMAND_STATS_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
  const demandStatsRead = device.createBuffer({ label: 'gi-demand-stats-read', size: DEMAND_STATS_WORDS * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const demandIndirectBuf = device.createBuffer({
    label: 'gi-demand-indirect',
    size: 36,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(demandIndirectBuf, 0, new Uint32Array([0, 1, 1, 0, 1, 1, 0, 1, 1]))
  const markUbo = device.createBuffer({ label: 'gi-demand-mark-ubo', size: MARK_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const markRaw = new ArrayBuffer(MARK_UBO_BYTES)
  const markF32 = new Float32Array(markRaw)
  const markU32 = new Uint32Array(markRaw)
  const markI32 = new Int32Array(markRaw)

  // compactBinds[writeSetIdx][cascadeIdx]: reads the mip 0 the grid pass just wrote.
  const compactBinds: GPUBindGroup[][] = [0, 1].map((s) =>
    [0, 1, 2].map((c) =>
      device.createBindGroup({
        label: `gi-demand-compact-bg-${s}-${c}`,
        layout: compactLayout,
        entries: [
          { binding: 0, resource: casMipViews[s][c][0] },
          { binding: 1, resource: { buffer: demandMarks } },
          { binding: 2, resource: { buffer: demandState } },
          { binding: 3, resource: { buffer: demandList } },
          { binding: 4, resource: { buffer: injectUbos[c] } },
        ],
      }),
    ),
  )
  const finalizeBind = device.createBindGroup({
    label: 'gi-demand-finalize-bg',
    layout: finalizeLayout,
    entries: [
      { binding: 0, resource: { buffer: demandState } },
      { binding: 1, resource: { buffer: demandList } },
      { binding: 2, resource: { buffer: demandStatsBuf } },
      { binding: 3, resource: { buffer: demandIndirectBuf } },
    ],
  })
  const clearBind = device.createBindGroup({
    label: 'gi-demand-clear-bg',
    layout: clearLayout,
    entries: [{ binding: 0, resource: { buffer: demandMarks } }],
  })
  let markBind: GPUBindGroup | null = null
  let markDepth: GPUTextureView | null = null

  const specularUbo = device.createBuffer({ label: 'gi-specular-ubo', size: SPECULAR_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const specRaw = new ArrayBuffer(SPECULAR_UBO_BYTES)
  const specF32 = new Float32Array(specRaw)
  const specI32 = new Int32Array(specRaw)

  // Constant mip uniforms for mip 0->1 and mip 1->2 (same dims across all 3 cascades).
  const mipUbos: [GPUBuffer, GPUBuffer] = [0, 1].map((m) => {
    const buf = device.createBuffer({ label: `gi-mip-ubo-${m + 1}`, size: MIP_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const raw = new ArrayBuffer(MIP_UBO_BYTES)
    const u32 = new Uint32Array(raw)
    const srcW = dimX >> m
    const srcH = dimY >> m
    const srcD = dimZ >> m
    u32[0] = Math.max(1, srcW >> 1)
    u32[1] = Math.max(1, srcH >> 1)
    u32[2] = Math.max(1, srcD >> 1)
    u32[3] = 0
    u32[4] = srcW
    u32[5] = srcH
    u32[6] = srcD
    u32[7] = 0
    device.queue.writeBuffer(buf, 0, raw)
    return buf
  }) as [GPUBuffer, GPUBuffer]

  // Pre-built static mip bind groups: mipBinds[setIdx][cascadeIdx][mipIdx (0 => 0->1, 1 => 1->2)].
  const mipBinds: GPUBindGroup[][][] = [0, 1].map((s) =>
    [0, 1, 2].map((c) =>
      [0, 1].map((m) =>
        device.createBindGroup({
          label: `gi-mip-bg-${s}-${c}-${m + 1}`,
          layout: mipLayout,
          entries: [
            { binding: 0, resource: casMipViews[s][c][m] },
            { binding: 1, resource: casMipViews[s][c][m + 1] },
            { binding: 2, resource: { buffer: mipUbos[m] } },
          ],
        }),
      ),
    ),
  )

  const traceUbo = device.createBuffer({ label: 'gi-trace-ubo', size: TRACE_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const traceRaw = new ArrayBuffer(TRACE_UBO_BYTES)
  const traceF32 = new Float32Array(traceRaw)
  const traceU32 = new Uint32Array(traceRaw)
  const traceI32 = new Int32Array(traceRaw)
  /** Trace-frame base (cells): a whole multiple of every cascade's toroidal period per axis (#397, #407). */
  const traceBase = [0, 0, 0]
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a)
  const tracePeriod: [number, number, number] = [dimX, dimY, dimZ].map((d) =>
    cascadeVoxelCells.reduce((l, v) => {
      const vi = Math.round(v)
      if (!Number.isFinite(v) || Math.abs(v - vi) > 1e-6 || vi <= 0) return 0
      const p = vi * d
      return l === 0 ? 0 : (l / gcd(l, p)) * p
    }, 1),
  ) as [number, number, number]

  const temporalUbo = device.createBuffer({ label: 'gi-temporal-ubo', size: TEMPORAL_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const temporalRaw = new ArrayBuffer(TEMPORAL_UBO_BYTES)
  const temporalF32 = new Float32Array(temporalRaw)

  const atrousUbos: [GPUBuffer, GPUBuffer, GPUBuffer] = [0, 1, 2].map((i) =>
    device.createBuffer({ label: `gi-atrous-ubo-${i}`, size: ATROUS_UBO_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
  ) as [GPUBuffer, GPUBuffer, GPUBuffer]
  const atrousRaw = new ArrayBuffer(ATROUS_UBO_BYTES)
  const atrousF32 = new Float32Array(atrousRaw)

  // ── Persistent Screen-Space Textures (0 reallocs while renderSize <= maxSize) ──

  const skipPrivateScratch = options.skipPrivateScratch === true
  const initMax = options.maxSize ?? [1280, 720]
  let capW = Math.max(1, Math.round(initMax[0]))
  let capH = Math.max(1, Math.round(initMax[1]))

  const makeScreenTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba16float', usage: SCREEN_TEX_USAGE })
  const makeTagTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST })
  const dummySurfTagTex = makeTagTex('gi-dummy-surftag', 1, 1)
  device.queue.writeTexture({ texture: dummySurfTagTex }, new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4 }, [1, 1])
  const dummySurfTagView = dummySurfTagTex.createView()

  let rawGiTex = makeScreenTex('gi-raw', skipPrivateScratch ? 1 : capW, skipPrivateScratch ? 1 : capH)
  let rawGiView = rawGiTex.createView()
  // One layer, or two once lamps are denoised here too: 0 the GI's history, 1 the lamps'.
  let histLayers: 1 | 2 = 1
  const makeHistTex = (label: string) =>
    device.createTexture({ label, size: histLayers === 1 ? [capW, capH] : [capW, capH, histLayers], format: 'rgba16float', usage: SCREEN_TEX_USAGE })
  const histView = (tex: GPUTexture, layer: 0 | 1) =>
    histLayers === 1 ? tex.createView() : tex.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 })
  let histGiTex: [GPUTexture, GPUTexture] = [makeHistTex('gi-hist-0'), makeHistTex('gi-hist-1')]
  let histGiView: [GPUTextureView, GPUTextureView] = [histView(histGiTex[0], 0), histView(histGiTex[1], 0)]
  let histMomTex: [GPUTexture, GPUTexture] = [makeScreenTex('gi-mom-0', capW, capH), makeScreenTex('gi-mom-1', capW, capH)]
  let histMomView: [GPUTextureView, GPUTextureView] = [histMomTex[0].createView(), histMomTex[1].createView()]
  let prevGeomTex: [GPUTexture, GPUTexture] = [makeScreenTex('gi-geom-0', capW, capH), makeScreenTex('gi-geom-1', capW, capH)]
  let prevGeomView: [GPUTextureView, GPUTextureView] = [prevGeomTex[0].createView(), prevGeomTex[1].createView()]
  let surfTagHistTex: [GPUTexture, GPUTexture] = [makeTagTex('gi-surftag-0', capW, capH), makeTagTex('gi-surftag-1', capW, capH)]
  let surfTagHistView: [GPUTextureView, GPUTextureView] = [surfTagHistTex[0].createView(), surfTagHistTex[1].createView()]
  let atrousTex: [GPUTexture, GPUTexture] = [makeScreenTex('gi-atrous-0', capW, capH), makeScreenTex('gi-atrous-1', skipPrivateScratch ? 1 : capW, skipPrivateScratch ? 1 : capH)]
  let atrousView: [GPUTextureView, GPUTextureView] = [atrousTex[0].createView(), atrousTex[1].createView()]

  // ── Cached Bind Groups (zero steady-state per-frame allocations) ──────────

  interface InjectBindCache {
    albedo: GPUTextureView | null
    emissive: GPUTextureView | null
    // binds[readSetIdx] -> reads readSetIdx, writes 1 - readSetIdx
    binds: [GPUBindGroup, GPUBindGroup] | null
  }
  const injectCache: [InjectBindCache, InjectBindCache, InjectBindCache] = [
    { albedo: null, emissive: null, binds: null },
    { albedo: null, emissive: null, binds: null },
    { albedo: null, emissive: null, binds: null },
  ]

  let cachedDepth: GPUTextureView | null = null
  let cachedNormal: GPUTextureView | null = null
  let cachedVelocity: GPUTextureView | null = null
  let cachedSurfTag: GPUTextureView | null = null
  let cachedRawGi: GPUTextureView | null = null
  let cachedAtrous1: GPUTextureView | null = null
  let traceBinds: [GPUBindGroup, GPUBindGroup] | null = null
  let temporalBinds: [GPUBindGroup, GPUBindGroup] | null = null
  // atrousFirstBinds[histWriteIdx]: reads histGiView[histWriteIdx] + prevGeomView[histWriteIdx] -> writes atrousView[0] (step 1)
  let atrousFirstBinds: [GPUBindGroup, GPUBindGroup] | null = null
  // atrousStep1Binds[histWriteIdx]: reads atrousView[0] + prevGeomView[histWriteIdx] -> writes atrous1 (step 2)
  let atrousStep1Binds: [GPUBindGroup, GPUBindGroup] | null = null
  // atrousStep2Binds[histWriteIdx]: reads atrous1 + prevGeomView[histWriteIdx] -> writes atrousView[0] (step 4)
  let atrousStep2Binds: [GPUBindGroup, GPUBindGroup] | null = null

  // The passes that carry the lamps too, and what they were bound to. `temporal` is indexed by the history read,
  // `atrous` by the wavelet pass (steps 1 and 2) and then the history written.
  let lampBinds: { temporal: [GPUBindGroup, GPUBindGroup]; atrous: [[GPUBindGroup, GPUBindGroup], [GPUBindGroup, GPUBindGroup]] } | null = null
  const lampBound: (GPUTextureView | null)[] = new Array<GPUTextureView | null>(9).fill(null)

  const invalidateScreenCaches = () => {
    cachedDepth = null
    cachedNormal = null
    cachedVelocity = null
    cachedSurfTag = null
    cachedRawGi = null
    cachedAtrous1 = null
    traceBinds = null
    temporalBinds = null
    atrousFirstBinds = null
    atrousStep1Binds = null
    atrousStep2Binds = null
    lampBinds = null
  }

  const getInjectBind = (cascadeIdx: 0 | 1 | 2, src: VoxelGridSource, readSet: 0 | 1): GPUBindGroup => {
    const slot = injectCache[cascadeIdx]
    if (slot.binds && slot.albedo === src.albedoOpacity && slot.emissive === src.emissiveSun) {
      return slot.binds[readSet]
    }
    slot.albedo = src.albedoOpacity
    slot.emissive = src.emissiveSun
    const makeBg = (r: 0 | 1): GPUBindGroup => {
      const w: 0 | 1 = r === 0 ? 1 : 0
      return device.createBindGroup({
        label: `gi-inject-bg-c${cascadeIdx}-r${r}`,
        layout: injectLayout,
        entries: [
          { binding: 0, resource: src.albedoOpacity },
          { binding: 1, resource: src.emissiveSun },
          { binding: 2, resource: casFullViews[r][0] },
          { binding: 3, resource: casFullViews[r][1] },
          { binding: 4, resource: casFullViews[r][2] },
          { binding: 5, resource: { buffer: facesBuf[r] } },
          { binding: 6, resource: casMipViews[w][cascadeIdx][0] },
          { binding: 7, resource: { buffer: facesBuf[w] } },
          { binding: 8, resource: repeatSampler },
          { binding: 9, resource: { buffer: injectUbos[cascadeIdx] } },
          { binding: 10, resource: { buffer: demandList } },
        ],
      })
    }
    slot.binds = [makeBg(0), makeBg(1)]
    return slot.binds[readSet]
  }

  const ensureScreenBinds = (
    depth: GPUTextureView,
    normal: GPUTextureView,
    velocity: GPUTextureView,
    surfTag: GPUTextureView,
    activeRawGi: GPUTextureView,
    activeAtrous1: GPUTextureView,
  ) => {
    if (
      traceBinds &&
      temporalBinds &&
      atrousFirstBinds &&
      atrousStep1Binds &&
      atrousStep2Binds &&
      cachedDepth === depth &&
      cachedNormal === normal &&
      cachedVelocity === velocity &&
      cachedSurfTag === surfTag &&
      cachedRawGi === activeRawGi &&
      cachedAtrous1 === activeAtrous1
    ) {
      return
    }
    cachedDepth = depth
    cachedNormal = normal
    cachedVelocity = velocity
    cachedSurfTag = surfTag
    cachedRawGi = activeRawGi
    cachedAtrous1 = activeAtrous1

    traceBinds = [0, 1].map((casIdx) =>
      device.createBindGroup({
        label: `gi-trace-bg-${casIdx}`,
        layout: traceLayout,
        entries: [
          { binding: 0, resource: depth },
          { binding: 1, resource: normal },
          { binding: 2, resource: casFullViews[casIdx][0] },
          { binding: 3, resource: casFullViews[casIdx][1] },
          { binding: 4, resource: casFullViews[casIdx][2] },
          { binding: 5, resource: { buffer: facesBuf[casIdx] } },
          { binding: 6, resource: activeRawGi },
          { binding: 7, resource: repeatSampler },
          { binding: 8, resource: { buffer: traceUbo } },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup]

    temporalBinds = [0, 1].map((r) => {
      const w: 0 | 1 = r === 0 ? 1 : 0
      return device.createBindGroup({
        label: `gi-temporal-bg-${r}to${w}`,
        layout: temporalLayout,
        entries: [
          { binding: 0, resource: activeRawGi },
          { binding: 1, resource: depth },
          { binding: 2, resource: normal },
          { binding: 3, resource: velocity },
          { binding: 4, resource: histGiView[r] },
          { binding: 5, resource: histMomView[r] },
          { binding: 6, resource: prevGeomView[r] },
          { binding: 7, resource: histGiView[w] },
          { binding: 8, resource: histMomView[w] },
          { binding: 9, resource: prevGeomView[w] },
          { binding: 10, resource: { buffer: temporalUbo } },
          { binding: 11, resource: surfTag },
          { binding: 12, resource: surfTagHistView[r] },
          { binding: 13, resource: surfTagHistView[w] },
        ],
      })
    }) as [GPUBindGroup, GPUBindGroup]

    atrousFirstBinds = [0, 1].map((histIdx) =>
      device.createBindGroup({
        label: `gi-atrous-0-h${histIdx}`,
        layout: atrousLayout,
        entries: [
          { binding: 0, resource: histGiView[histIdx] },
          { binding: 1, resource: prevGeomView[histIdx] },
          { binding: 2, resource: atrousView[0] },
          { binding: 3, resource: { buffer: atrousUbos[0] } },
          { binding: 4, resource: surfTagHistView[histIdx] },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup]

    atrousStep1Binds = [0, 1].map((histIdx) =>
      device.createBindGroup({
        label: `gi-atrous-1-h${histIdx}`,
        layout: atrousLayout,
        entries: [
          { binding: 0, resource: atrousView[0] },
          { binding: 1, resource: prevGeomView[histIdx] },
          { binding: 2, resource: activeAtrous1 },
          { binding: 3, resource: { buffer: atrousUbos[1] } },
          { binding: 4, resource: surfTagHistView[histIdx] },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup]

    atrousStep2Binds = [0, 1].map((histIdx) =>
      device.createBindGroup({
        label: `gi-atrous-2-h${histIdx}`,
        layout: atrousLayout,
        entries: [
          { binding: 0, resource: activeAtrous1 },
          { binding: 1, resource: prevGeomView[histIdx] },
          { binding: 2, resource: atrousView[0] },
          { binding: 3, resource: { buffer: atrousUbos[2] } },
          { binding: 4, resource: surfTagHistView[histIdx] },
        ],
      }),
    ) as [GPUBindGroup, GPUBindGroup]
  }

  // ── The lamps' passes (#2646, slice R3a), made when the fold is first asked for ──

  let lampPipes: { temporal: GPUComputePipeline; temporalLayout: GPUBindGroupLayout; atrous: GPUComputePipeline; atrousLayout: GPUBindGroupLayout } | null = null
  let lampPipesLoading: Promise<boolean> | null = null
  const makeLampPipes = async (): Promise<boolean> => {
    const COMPUTE = GPUShaderStage.COMPUTE
    const [temporalLampMod, atrousLampMod] = await Promise.all([
      shader(device, 'gi-svgf-temporal-lamps', buildLampTemporalWgsl()),
      shader(device, 'gi-svgf-atrous-lamps', buildLampAtrousWgsl()),
    ])
    // The history out becomes a two-layer array, so the pass stays at the baseline's four storage textures.
    const lampTemporalLayout = device.createBindGroupLayout({
      label: 'gi-svgf-temporal-lamps-layout',
      entries: [
        ...temporalEntries.map((e): GPUBindGroupLayoutEntry => e.binding === 7
          ? { binding: 7, visibility: COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' } }
          : e),
        { binding: 14, visibility: COMPUTE, texture: { sampleType: 'float' } },
        { binding: 15, visibility: COMPUTE, texture: { sampleType: 'float' } },
        { binding: 16, visibility: COMPUTE, texture: { sampleType: 'float' } },
      ],
    })
    const lampAtrousLayout = device.createBindGroupLayout({
      label: 'gi-svgf-atrous-lamps-layout',
      entries: [
        ...atrousEntries,
        { binding: 5, visibility: COMPUTE, texture: { sampleType: 'float' } },
        { binding: 6, visibility: COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    const [temporal, atrous] = await Promise.all([
      createComputePipelineAsync(device, {
        label: 'gi-svgf-temporal-lamps',
        layout: device.createPipelineLayout({ bindGroupLayouts: [lampTemporalLayout] }),
        compute: { module: temporalLampMod, entryPoint: 'cs_svgf_temporal' },
      }, { ...giMeta, shaderId: 'gi-svgf-temporal-lamps' }),
      createComputePipelineAsync(device, {
        label: 'gi-svgf-atrous-lamps',
        layout: device.createPipelineLayout({ bindGroupLayouts: [lampAtrousLayout] }),
        compute: { module: atrousLampMod, entryPoint: 'cs_svgf_atrous' },
      }, { ...giMeta, shaderId: 'gi-svgf-atrous-lamps' }),
    ])
    if (destroyed) return false
    lampPipes = { temporal, temporalLayout: lampTemporalLayout, atrous, atrousLayout: lampAtrousLayout }
    return true
  }

  /** Gives the history its second layer. The GI's own history starts anew, once. */
  const ensureLampHistory = () => {
    if (histLayers === 2) return
    histLayers = 2
    histGiTex[0].destroy(); histGiTex[1].destroy()
    histGiTex = [makeHistTex('gi-hist-0'), makeHistTex('gi-hist-1')]
    histGiView = [histView(histGiTex[0], 0), histView(histGiTex[1], 0)]
    invalidateScreenCaches()
    historyValid = false
    lampHistoryValid = false
  }

  const ensureLampBinds = (
    depth: GPUTextureView, normal: GPUTextureView, velocity: GPUTextureView, surfTag: GPUTextureView,
    rawGi: GPUTextureView, atrous1: GPUTextureView, lamps: VoxelGILampInput,
  ) => {
    const b = lampBound
    if (
      lampBinds && b[0] === depth && b[1] === normal && b[2] === velocity && b[3] === surfTag && b[4] === rawGi && b[5] === atrous1
      && b[6] === lamps.diffuse && b[7] === lamps.specular && b[8] === lamps.output
    ) return lampBinds
    b[0] = depth; b[1] = normal; b[2] = velocity; b[3] = surfTag; b[4] = rawGi; b[5] = atrous1
    b[6] = lamps.diffuse; b[7] = lamps.specular; b[8] = lamps.output
    const lampHist = [histView(histGiTex[0], 1), histView(histGiTex[1], 1)] as const
    const makeTemporal = (r: 0 | 1) => {
      const w: 0 | 1 = r === 0 ? 1 : 0
      return device.createBindGroup({
        label: `gi-temporal-lamps-bg-${r}to${w}`,
        layout: lampPipes!.temporalLayout,
        entries: [
          { binding: 0, resource: rawGi },
          { binding: 1, resource: depth },
          { binding: 2, resource: normal },
          { binding: 3, resource: velocity },
          { binding: 4, resource: histGiView[r] },
          { binding: 5, resource: histMomView[r] },
          { binding: 6, resource: prevGeomView[r] },
          { binding: 7, resource: histGiTex[w].createView({ dimension: '2d-array', arrayLayerCount: 2 }) },
          { binding: 8, resource: histMomView[w] },
          { binding: 9, resource: prevGeomView[w] },
          { binding: 10, resource: { buffer: temporalUbo } },
          { binding: 11, resource: surfTag },
          { binding: 12, resource: surfTagHistView[r] },
          { binding: 13, resource: surfTagHistView[w] },
          { binding: 14, resource: lamps.diffuse },
          { binding: 15, resource: lamps.specular },
          { binding: 16, resource: lampHist[r] },
        ],
      })
    }
    const makeAtrous = (pass: 0 | 1, hist: 0 | 1) => device.createBindGroup({
      label: `gi-atrous-lamps-${pass}-h${hist}`,
      layout: lampPipes!.atrousLayout,
      entries: [
        { binding: 0, resource: pass === 0 ? histGiView[hist] : atrousView[0] },
        { binding: 1, resource: prevGeomView[hist] },
        { binding: 2, resource: pass === 0 ? atrousView[0] : atrous1 },
        { binding: 3, resource: { buffer: atrousUbos[pass] } },
        { binding: 4, resource: surfTagHistView[hist] },
        { binding: 5, resource: pass === 0 ? lampHist[hist] : lamps.diffuse },
        { binding: 6, resource: pass === 0 ? lamps.diffuse : lamps.output },
      ],
    })
    lampBinds = {
      temporal: [makeTemporal(0), makeTemporal(1)],
      atrous: [[makeAtrous(0, 0), makeAtrous(0, 1)], [makeAtrous(1, 0), makeAtrous(1, 1)]],
    }
    return lampBinds
  }

  // ── Runtime State ─────────────────────────────────────────────────────────

  let casCurIdx: 0 | 1 = 0
  let casValid = false
  let curOrigins: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ]

  let histReadIdx: 0 | 1 = 0
  let historyValid = false
  /** Whether last frame's denoise carried lamps, so layer 1 of the history and the geometry beside it are theirs. */
  let lampHistoryValid = false
  /** Last traced frame's eye (cells, f64) and forward: SVGF compares depths along that forward (#407). */
  const prevEye = [0, 0, 0], prevFwd = [0, 0, -1]
  let prevCamValid = false
  let prevRenderW = 0
  let prevRenderH = 0
  let lastRenderW = 0
  let lastRenderH = 0
  let lastMode: GiTraceMode = GI_MODE_STOCHASTIC
  let reallocs = 0
  let frames = 0
  let injectCalls = 0
  let resets = 0
  let lastOutTex: GPUTexture = atrousTex[0]
  let lastOutView: GPUTextureView = atrousView[0]
  let destroyed = false

  let depthSource: VoxelGIDepthSource | null = null
  let demandInjects = 0
  let lastInjectDemand = false
  let demandCounts: readonly number[] = new Array<number>(DEMAND_STATS_WORDS).fill(0)
  let demandReading: Promise<VoxelGIDemandStats> | null = null
  const demandStatsNow = (): VoxelGIDemandStats => ({
    enabled: demandEnabled,
    lastInjectDemand,
    demandInjects,
    budget: demandBudget,
    totalCells,
    activeCells: demandCounts[3],
    activeCellsPerCascade: [demandCounts[0], demandCounts[1], demandCounts[2]],
    visibleCells: demandCounts[4],
    fullUpdateCells: demandCounts[5],
    backgroundCells: demandCounts[6],
    wantedCells: demandCounts[7],
  })

  const ensureCapacity = (w: number, h: number) => {
    if (w <= capW && h <= capH) return
    capW = Math.max(capW, w)
    capH = Math.max(capH, h)
    rawGiTex.destroy()
    histGiTex[0].destroy(); histGiTex[1].destroy()
    histMomTex[0].destroy(); histMomTex[1].destroy()
    prevGeomTex[0].destroy(); prevGeomTex[1].destroy()
    surfTagHistTex[0].destroy(); surfTagHistTex[1].destroy()
    atrousTex[0].destroy(); atrousTex[1].destroy()

    rawGiTex = makeScreenTex('gi-raw', skipPrivateScratch ? 1 : capW, skipPrivateScratch ? 1 : capH)
    rawGiView = rawGiTex.createView()
    histGiTex = [makeHistTex('gi-hist-0'), makeHistTex('gi-hist-1')]
    histGiView = [histView(histGiTex[0], 0), histView(histGiTex[1], 0)]
    histMomTex = [makeScreenTex('gi-mom-0', capW, capH), makeScreenTex('gi-mom-1', capW, capH)]
    histMomView = [histMomTex[0].createView(), histMomTex[1].createView()]
    prevGeomTex = [makeScreenTex('gi-geom-0', capW, capH), makeScreenTex('gi-geom-1', capW, capH)]
    prevGeomView = [prevGeomTex[0].createView(), prevGeomTex[1].createView()]
    surfTagHistTex = [makeTagTex('gi-surftag-0', capW, capH), makeTagTex('gi-surftag-1', capW, capH)]
    surfTagHistView = [surfTagHistTex[0].createView(), surfTagHistTex[1].createView()]
    atrousTex = [makeScreenTex('gi-atrous-0', capW, capH), makeScreenTex('gi-atrous-1', skipPrivateScratch ? 1 : capW, skipPrivateScratch ? 1 : capH)]
    atrousView = [atrousTex[0].createView(), atrousTex[1].createView()]

    lastOutTex = atrousTex[0]
    lastOutView = atrousView[0]
    invalidateScreenCaches()
    historyValid = false
    lampHistoryValid = false
    reallocs++
  }

  /** The uniforms of pass 4. `giLive`: the GI was traced this frame (the lamps' filters alone read it). */
  const writeDenoise = (
    input: Pick<VoxelGITraceInput, 'camera'>, renderW: number, renderH: number, normEnc: GiNormalEncoding,
    atrousCount: number, resetGi: boolean, lamps: VoxelGILampInput | undefined, giLive: boolean,
  ) => {
    const cam = input.camera
    const nearDist = cam.near ?? NEAR
    const farDist = cam.far ?? FAR
    // ── Write Pass 4a (SVGF temporal) uniforms ─────────────────────────────
    temporalF32[0] = renderW
    temporalF32[1] = renderH
    temporalF32[2] = 1 / renderW
    temporalF32[3] = 1 / renderH

    temporalF32[4] = prevRenderW
    temporalF32[5] = prevRenderH
    temporalF32[6] = prevRenderW > 0 ? 1 / prevRenderW : 0
    temporalF32[7] = prevRenderH > 0 ? 1 / prevRenderH : 0

    temporalF32[8] = nearDist
    temporalF32[9] = farDist
    temporalF32[10] = normEnc
    temporalF32[11] = resetGi ? 1 : 0

    temporalF32[12] = maxHistory
    temporalF32[13] = 0.05
    temporalF32[14] = 0.05
    temporalF32[15] = 0.85

    if (!prevCamValid) { prevEye[0] = cam.eye[0]; prevEye[1] = cam.eye[1]; prevEye[2] = cam.eye[2]; prevFwd[0] = cam.forward[0]; prevFwd[1] = cam.forward[1]; prevFwd[2] = cam.forward[2] }
    temporalF32[16] = cam.forward[0]; temporalF32[17] = cam.forward[1]; temporalF32[18] = cam.forward[2]; temporalF32[19] = cam.tanHalf
    temporalF32[20] = cam.right[0]; temporalF32[21] = cam.right[1]; temporalF32[22] = cam.right[2]; temporalF32[23] = cam.aspect
    temporalF32[24] = cam.up[0]; temporalF32[25] = cam.up[1]; temporalF32[26] = cam.up[2]; temporalF32[27] = lamps ? lamps.alpha : 0
    temporalF32[28] = prevFwd[0]; temporalF32[29] = prevFwd[1]; temporalF32[30] = prevFwd[2]; temporalF32[31] = lamps && lampHistoryValid && !lamps.reset ? 1 : 0
    temporalF32[32] = cam.eye[0] - prevEye[0]; temporalF32[33] = cam.eye[1] - prevEye[1]; temporalF32[34] = cam.eye[2] - prevEye[2]; temporalF32[35] = lamps && giLive ? 1 : 0
    prevEye[0] = cam.eye[0]; prevEye[1] = cam.eye[1]; prevEye[2] = cam.eye[2]
    prevFwd[0] = cam.forward[0]; prevFwd[1] = cam.forward[1]; prevFwd[2] = cam.forward[2]
    prevCamValid = true

    device.queue.writeBuffer(temporalUbo, 0, temporalRaw)

    // ── Write Pass 4b (3x à-trous) uniforms into 3 separate UBOs ───────────
    for (let i = 0; i < atrousCount; i++) {
      atrousF32[0] = renderW
      atrousF32[1] = renderH
      atrousF32[2] = 1 / renderW
      atrousF32[3] = 1 / renderH

      atrousF32[4] = nearDist
      atrousF32[5] = farDist
      atrousF32[6] = normEnc
      atrousF32[7] = lamps && giLive ? 1 : 0

      atrousF32[8] = ATROUS_STEPS[i]
      atrousF32[9] = sigmaZ
      atrousF32[10] = sigmaL
      atrousF32[11] = normalPower

      device.queue.writeBuffer(atrousUbos[i], 0, atrousRaw)
    }
  }

  /** Pass 4 itself, with the lamps beside the GI where their bind groups are given. Returns the filtered GI. */
  const encodeDenoise = (
    encoder: GPUCommandEncoder, renderW: number, renderH: number, atrousCount: number, lamps: typeof lampBinds,
    activeAtrous1Tex: GPUTexture, activeAtrous1View: GPUTextureView, timing?: VoxelGITraceTiming,
  ): GPUTextureView => {
    const gx = (renderW + 7) >> 3
    const gy = (renderH + 7) >> 3
    // Pass 4a: cs_svgf_temporal
    const histWriteIdx: 0 | 1 = histReadIdx === 0 ? 1 : 0
    const tempPass = encoder.beginComputePass(
      timing?.temporal ? { label: 'gi-svgf-temporal', timestampWrites: timing.temporal } : { label: 'gi-svgf-temporal' },
    )
    tempPass.setPipeline(lamps ? lampPipes!.temporal : temporalPipe)
    tempPass.setBindGroup(0, lamps ? lamps.temporal[histReadIdx] : temporalBinds![histReadIdx])
    tempPass.dispatchWorkgroups(gx, gy)
    tempPass.end()

    // Pass 4b: 3-pass Edge-Stopping À-trous Wavelet Filter (step = 1, 2, 4)
    let outTex: GPUTexture = histGiTex[histWriteIdx]
    let outView: GPUTextureView = histGiView[histWriteIdx]

    if (atrousCount > 0) {
      const atrousList: [GPUBindGroup | undefined, GPUTexture, GPUTextureView][] = [
        [lamps ? lamps.atrous[0][histWriteIdx] : atrousFirstBinds![histWriteIdx], atrousTex[0], atrousView[0]],
        [lamps ? lamps.atrous[1][histWriteIdx] : atrousStep1Binds![histWriteIdx], activeAtrous1Tex, activeAtrous1View],
        [atrousStep2Binds?.[histWriteIdx], atrousTex[0], atrousView[0]],
      ]
      for (let i = 0; i < atrousCount; i++) {
        let ts: GPUComputePassTimestampWrites | undefined
        if (timing?.atrous) {
          if (atrousCount === 1) {
            ts = timing.atrous
          } else if (i === 0 && timing.atrous.beginningOfPassWriteIndex !== undefined) {
            ts = { querySet: timing.atrous.querySet, beginningOfPassWriteIndex: timing.atrous.beginningOfPassWriteIndex }
          } else if (i === atrousCount - 1 && timing.atrous.endOfPassWriteIndex !== undefined) {
            ts = { querySet: timing.atrous.querySet, endOfPassWriteIndex: timing.atrous.endOfPassWriteIndex }
          }
        }
        const aPass = encoder.beginComputePass(
          ts ? { label: `gi-svgf-atrous-${ATROUS_STEPS[i]}`, timestampWrites: ts } : { label: `gi-svgf-atrous-${ATROUS_STEPS[i]}` },
        )
        // The lamps are done after steps 1 and 2; step 4 is the GI's alone.
        aPass.setPipeline(lamps && i < 2 ? lampPipes!.atrous : atrousPipe)
        aPass.setBindGroup(0, atrousList[i][0]!)
        aPass.dispatchWorkgroups(gx, gy)
        aPass.end()
        outTex = atrousList[i][1]
        outView = atrousList[i][2]
      }
    }

    histReadIdx = histWriteIdx
    prevRenderW = renderW
    prevRenderH = renderH
    lastRenderW = renderW
    lastRenderH = renderH
    lastOutTex = outTex
    lastOutView = outView
    return outView
  }

  const self: VoxelGIPass = {
    get giView() {
      return lastOutView
    },
    get giTexture() {
      return lastOutTex
    },
    get rawGiView() {
      return rawGiView
    },
    get rawGiTexture() {
      return rawGiTex
    },
    get cascadeViews() {
      return casFullViews[casCurIdx]
    },
    get cascadeTextures() {
      return casTex[casCurIdx]
    },
    get linearSampler() {
      return linearSampler
    },
    get cascadeSampler() {
      return repeatSampler
    },
    get specularParams() {
      return specularUbo
    },

    setDepthSource(source) {
      depthSource = source
    },

    readDemandStats() {
      if (destroyed) throw new Error('VoxelGIPass was destroyed')
      // One read at a time: the staging buffer is mapped until it resolves.
      demandReading ??= (async () => {
        const enc = device.createCommandEncoder({ label: 'gi-demand-stats' })
        enc.copyBufferToBuffer(demandStatsBuf, 0, demandStatsRead, 0, DEMAND_STATS_WORDS * 4)
        device.queue.submit([enc.finish()])
        try {
          await demandStatsRead.mapAsync(GPUMapMode.READ)
          demandCounts = Array.from(new Uint32Array(demandStatsRead.getMappedRange()))
          demandStatsRead.unmap()
        } finally {
          demandReading = null
        }
        return demandStatsNow()
      })()
      return demandReading
    },

    get lit() { return casValid },

    inject(encoder, input, timing) {
      if (destroyed) throw new Error('VoxelGIPass was destroyed')
      const sources: readonly [VoxelGridSource, VoxelGridSource, VoxelGridSource] | null =
        input.cascadeSources ?? (input.source ? [input.source, input.source, input.source] : null)
      if (!sources) throw new Error('VoxelGIPass.inject requires either `source` or `cascadeSources`')

      const readSet = casCurIdx
      const writeSet: 0 | 1 = readSet === 0 ? 1 : 0
      const doReset = !casValid || !!input.reset
      const feedback = Math.max(0, Math.min(0.85, input.bounceFeedback ?? defaultFeedback))
      // Each cascade's stride and the gather rays follow the lighting budget (light-budget.ts: `giHalfRate`, `giFarLean`).
      const budget = lightBudget()
      const gatherAlpha = Math.max(0.1, Math.min(1.0, input.gatherTemporalAlpha ?? 0.55))
      const gatherRaysBase = Math.max(4, Math.min(16, budget.giGatherRays, Math.round(input.gatherRays ?? 12)))
      const sunDir = unitVec3(input.sunDir)
      const skyGround: Vec3 = input.sky.ground ?? [
        input.sky.horizon[0] * 0.22,
        input.sky.horizon[1] * 0.22,
        input.sky.horizon[2] * 0.22,
      ]
      const sunGlow = Math.max(0, input.sky.sunGlow ?? 0)
      // Demand needs history to gather against, so a reset or first frame is the full update.
      const demandSrc = input.demand !== undefined ? input.demand : depthSource
      const demandOn = demandEnabled && !doReset && !!demandSrc

      // Compute updated snapped toroidal anchors for all 3 cascades.
      const nextOrigins: [[number, number, number], [number, number, number], [number, number, number]] = [
        [
          snapAnchor(input.cameraPosCells[0], cascadeVoxelCells[0], dimX),
          snapAnchor(input.cameraPosCells[1], cascadeVoxelCells[0], dimY),
          snapAnchor(input.cameraPosCells[2], cascadeVoxelCells[0], dimZ),
        ],
        [
          snapAnchor(input.cameraPosCells[0], cascadeVoxelCells[1], dimX),
          snapAnchor(input.cameraPosCells[1], cascadeVoxelCells[1], dimY),
          snapAnchor(input.cameraPosCells[2], cascadeVoxelCells[1], dimZ),
        ],
        [
          snapAnchor(input.cameraPosCells[0], cascadeVoxelCells[2], dimX),
          snapAnchor(input.cameraPosCells[1], cascadeVoxelCells[2], dimY),
          snapAnchor(input.cameraPosCells[2], cascadeVoxelCells[2], dimZ),
        ],
      ]

      // Count actual injections, since the frame pacer can carry the entire GI pass. The
      // demand worklist has its own slice selection and requires all three grid passes.
      const off = (globalThis as { engine?: { off?: ReadonlySet<string> } }).engine?.off
      const stagger = !doReset && !demandOn && !off?.has('giCascadeStride')
      let active = 0
      let mirror = 0
      let lastActive = 0
      // Write separate uniform buffer for each cascade before encoding compute passes.
      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        const stride = giStride(input.amortizeStride, c, budget)
        const due = c === 0 || (c === 1 ? injectCalls % 2 === 1 : injectCalls % 4 === 0)
        const prev = curOrigins[c], next = nextOrigins[c]
        const shifted = prev[0] !== next[0] || prev[1] !== next[1] || prev[2] !== next[2]
        const zBase = c * 2
        // The voxelizer still runs each turn. Remember its exact world-Z residues, even
        // across governor changes. All live strides divide 64. Other strides, full edits
        // (stride 1), budget transitions and newly exposed slabs run immediately.
        if (stagger && !due && !shifted && stride === lastStride[c] && stride > 1 && 64 % stride === 0) {
          if (!(deferredZ[zBase] | deferredZ[zBase + 1])) mirror |= 1 << c
          for (let z = -injectCalls & (stride - 1); z < 64; z += stride) {
            deferredZ[zBase + (z >> 5)] |= 1 << (z & 31)
          }
          continue
        }
        lastStride[c] = stride
        active |= 1 << c
        lastActive = c
        const src = sources[c]
        const prevValidBit = doReset ? 0 : 1
        const forceFullBit = doReset ? 2 : 0
        const flags = prevValidBit | forceFullBit | (demandOn ? 4 : 0) | (stride << 8)

        injectU32[0] = c
        injectU32[1] = dimX
        injectU32[2] = dimY
        injectU32[3] = dimZ

        injectI32[4] = nextOrigins[c][0]
        injectI32[5] = nextOrigins[c][1]
        injectI32[6] = nextOrigins[c][2]
        injectI32[7] = injectCalls

        injectI32[8] = curOrigins[c][0]
        injectI32[9] = curOrigins[c][1]
        injectI32[10] = curOrigins[c][2]
        injectI32[11] = flags

        injectF32[12] = src.originCells[0]
        injectF32[13] = src.originCells[1]
        injectF32[14] = src.originCells[2]
        injectF32[15] = src.voxelCells

        injectF32[16] = src.size[0]
        injectF32[17] = src.size[1]
        injectF32[18] = src.size[2]
        injectF32[19] = cascadeVoxelCells[c]

        injectF32[20] = sunDir[0]
        injectF32[21] = sunDir[1]
        injectF32[22] = sunDir[2]
        injectF32[23] = feedback

        injectF32[24] = input.sunIrradiance[0]
        injectF32[25] = input.sunIrradiance[1]
        injectF32[26] = input.sunIrradiance[2]
        injectF32[27] = maxRadiance

        injectF32[28] = input.sky.zenith[0]
        injectF32[29] = input.sky.zenith[1]
        injectF32[30] = input.sky.zenith[2]
        injectF32[31] = maxAlbedo

        injectF32[32] = input.sky.horizon[0]
        injectF32[33] = input.sky.horizon[1]
        injectF32[34] = input.sky.horizon[2]
        injectF32[35] = gatherAlpha

        injectF32[36] = skyGround[0]
        injectF32[37] = skyGround[1]
        injectF32[38] = skyGround[2]
        // Cascade 0 gets full gather ray budget; coarser outer cascades amortize naturally.
        injectF32[39] = c === 0 ? gatherRaysBase : Math.max(4, gatherRaysBase >> 1)

        for (let pc = 0; pc < GI_CASCADE_COUNT; pc++) {
          const base = 40 + pc * 4
          injectI32[base] = curOrigins[pc][0]
          injectI32[base + 1] = curOrigins[pc][1]
          injectI32[base + 2] = curOrigins[pc][2]
          injectI32[base + 3] = doReset ? 0 : 1
        }

        injectF32[52] = cascadeVoxelCells[0]
        injectF32[53] = cascadeVoxelCells[1]
        injectF32[54] = cascadeVoxelCells[2]
        injectF32[55] = sunGlow
        injectU32[56] = deferredZ[zBase]
        injectU32[57] = deferredZ[zBase + 1]
        deferredZ[zBase] = deferredZ[zBase + 1] = 0

        device.queue.writeBuffer(injectUbos[c], 0, injectRaw)
      }

      // The reflection-cone lookup (GI_SPECULAR_WGSL) reads the cascades this call writes.
      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        specI32[c * 4] = nextOrigins[c][0]
        specI32[c * 4 + 1] = nextOrigins[c][1]
        specI32[c * 4 + 2] = nextOrigins[c][2]
        specI32[c * 4 + 3] = 1
      }
      specF32.set(cascadeVoxelCells, 12)
      specF32[15] = 0
      specF32.set(cascadeSize, 16)
      specF32[19] = 0
      specF32.set(input.sky.zenith, 20)
      specF32[23] = sunGlow
      specF32.set(input.sky.horizon, 24)
      specF32[27] = 0
      specF32.set(skyGround, 28)
      specF32[31] = 0
      specF32.set(sunDir, 32)
      specF32[35] = 0
      device.queue.writeBuffer(specularUbo, 0, specRaw)

      if (demandOn && demandSrc) {
        const cam = demandSrc.camera
        const markW = Math.max(1, Math.round(demandSrc.renderSize[0]))
        const markH = Math.max(1, Math.round(demandSrc.renderSize[1]))
        markF32[0] = markW
        markF32[1] = markH
        markF32[2] = Math.max(1, Math.min(16, Math.round(demandSrc.stride ?? 8)))
        markF32[3] = injectCalls & 0xffff
        markF32.set(cam.eye, 4)
        markF32[7] = cam.near ?? NEAR
        markF32.set(cam.forward, 8)
        markF32[11] = cam.far ?? FAR
        markF32.set(cam.right, 12)
        markF32[15] = cam.tanHalf
        markF32.set(cam.up, 16)
        markF32[19] = cam.aspect
        markU32[20] = dimX
        markU32[21] = dimY
        markU32[22] = dimZ
        markU32[23] = 0
        for (let c = 0; c < GI_CASCADE_COUNT; c++) {
          markI32[24 + c * 4] = nextOrigins[c][0]
          markI32[25 + c * 4] = nextOrigins[c][1]
          markI32[26 + c * 4] = nextOrigins[c][2]
          markI32[27 + c * 4] = 1
        }
        markF32.set(cascadeVoxelCells, 36)
        markF32[39] = 0
        device.queue.writeBuffer(markUbo, 0, markRaw)
        if (!markBind || markDepth !== demandSrc.depth) {
          markDepth = demandSrc.depth
          markBind = device.createBindGroup({
            label: 'gi-demand-mark-bg',
            layout: markLayout,
            entries: [
              { binding: 0, resource: demandSrc.depth },
              { binding: 1, resource: { buffer: demandMarks } },
              { binding: 2, resource: { buffer: markUbo } },
            ],
          })
        }
      }

      // Pass 1: cs_inject_radiance for the cascades due this call.
      const gx0 = (dimX + 3) >> 2
      const gy0 = (dimY + 3) >> 2
      const gz0 = (dimZ + 3) >> 2

      const injectStartTs = timing?.all?.beginningOfPassWriteIndex !== undefined
        ? { querySet: timing.all.querySet, beginningOfPassWriteIndex: timing.all.beginningOfPassWriteIndex }
        : timing?.inject?.beginningOfPassWriteIndex !== undefined
          ? { querySet: timing.inject.querySet, beginningOfPassWriteIndex: timing.inject.beginningOfPassWriteIndex }
          : undefined
      // On a demand frame, no end-of-range timestamp goes after the demand passes when its range began
      // before them (`inject` and `all` ends). Chrome's Metal backend lost the device ("Insufficient
      // Memory") on that shape, even with a single 1-workgroup demand dispatch inside the range, while
      // the same passes ran clean untimed, with a begin alone, or with a `mip` range wholly after them
      // (M1 Pro, Chrome 158, November 28, 2026). `mip` timing still works on demand frames.
      const injectEndTs = !demandOn && timing?.inject?.endOfPassWriteIndex !== undefined
        ? { querySet: timing.inject.querySet, endOfPassWriteIndex: timing.inject.endOfPassWriteIndex }
        : undefined

      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        if (mirror & (1 << c)) {
          for (let m = 0; m < GI_MIP_COUNT; m++) {
            encoder.copyTextureToTexture(copyMips[readSet][c][m], copyMips[writeSet][c][m], copySizes[m])
          }
          const offset = c * faceCascadeBytes
          encoder.copyBufferToBuffer(facesBuf[readSet], offset, facesBuf[writeSet], offset, faceCascadeBytes)
        }
        if (!(active & (1 << c))) continue
        let ts: GPUComputePassTimestampWrites | undefined
        if (c === 0 && injectStartTs) ts = injectStartTs
        if (c === lastActive && injectEndTs) {
          ts = ts ? { ...ts, endOfPassWriteIndex: injectEndTs.endOfPassWriteIndex } : injectEndTs
        }
        const pass = encoder.beginComputePass(ts ? { label: `gi-inject-c${c}`, timestampWrites: ts } : { label: `gi-inject-c${c}` })
        pass.setPipeline(injectPipe)
        pass.setBindGroup(0, getInjectBind(c as 0 | 1 | 2, sources[c], readSet))
        pass.dispatchWorkgroups((dimX + 7) >> 3, (dimY + 7) >> 3, dimZ)
        pass.end()
      }

      // Pass 1b (demand): the grid pass above traced no gather rays. Clear and mark the voxels this
      // frame's depth shows, compact them (with a slow share of the unseen ones) into per-cascade
      // worklists under the budget, and trace gather rays for those voxels only. Each step is its own
      // pass, so no buffer is bound read-only and read-write in one pass.
      if (demandOn && demandSrc && markBind) {
        const clear = encoder.beginComputePass({ label: 'gi-demand-clear' })
        clear.setPipeline(clearPipe)
        clear.setBindGroup(0, clearBind)
        clear.dispatchWorkgroups(clearGroupsX, clearGroupsY)
        clear.end()

        const stride = markF32[2]
        const pick = encoder.beginComputePass({ label: 'gi-demand-pick' })
        pick.setPipeline(markPipe)
        pick.setBindGroup(0, markBind)
        pick.dispatchWorkgroups(Math.ceil(markF32[0] / stride / 8), Math.ceil(markF32[1] / stride / 8))
        pick.end()

        const compact = encoder.beginComputePass({ label: 'gi-demand-compact' })
        compact.setPipeline(compactPipe)
        for (let c = 0; c < GI_CASCADE_COUNT; c++) {
          compact.setBindGroup(0, compactBinds[writeSet][c])
          compact.dispatchWorkgroups(gx0, gy0, gz0)
        }
        compact.end()

        const finalize = encoder.beginComputePass({ label: 'gi-demand-finalize' })
        finalize.setPipeline(finalizePipe)
        finalize.setBindGroup(0, finalizeBind)
        finalize.dispatchWorkgroups(1)
        finalize.end()

        // Zero-waste indirect dispatch per cascade: only active workgroups run.
        const work = encoder.beginComputePass({ label: 'gi-inject-worklist' })
        work.setPipeline(worklistPipe)
        for (let c = 0; c < GI_CASCADE_COUNT; c++) {
          work.setBindGroup(0, getInjectBind(c as 0 | 1 | 2, sources[c], readSet))
          if (typeof work.dispatchWorkgroupsIndirect === 'function') {
            work.dispatchWorkgroupsIndirect(demandIndirectBuf, c * 12)
          } else {
            work.dispatchWorkgroups(demandCap / 64)
          }
        }
        work.end()
        demandInjects++
      }
      lastInjectDemand = demandOn

      // Pass 2: cs_mip_radiance (mip 0->1 and mip 1->2 for updated cascades).
      const mipStartTs = timing?.mip?.beginningOfPassWriteIndex !== undefined
        ? { querySet: timing.mip.querySet, beginningOfPassWriteIndex: timing.mip.beginningOfPassWriteIndex }
        : undefined
      const mipEndTs = !demandOn && timing?.all?.endOfPassWriteIndex !== undefined
        ? { querySet: timing.all.querySet, endOfPassWriteIndex: timing.all.endOfPassWriteIndex }
        : timing?.mip?.endOfPassWriteIndex !== undefined
          ? { querySet: timing.mip.querySet, endOfPassWriteIndex: timing.mip.endOfPassWriteIndex }
          : undefined

      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        if (!(active & (1 << c))) continue
        for (let m = 0; m < GI_MIP_COUNT - 1; m++) {
          const isFirstMip = c === 0 && m === 0
          const isLastMip = c === lastActive && m === GI_MIP_COUNT - 2
          let ts: GPUComputePassTimestampWrites | undefined
          if (isFirstMip && mipStartTs) ts = mipStartTs
          if (isLastMip && mipEndTs) {
            ts = ts ? { ...ts, endOfPassWriteIndex: mipEndTs.endOfPassWriteIndex } : mipEndTs
          }
          const dstW = Math.max(1, dimX >> (m + 1))
          const dstH = Math.max(1, dimY >> (m + 1))
          const dstD = Math.max(1, dimZ >> (m + 1))
          const pass = encoder.beginComputePass(ts ? { label: `gi-mip-c${c}-m${m + 1}`, timestampWrites: ts } : { label: `gi-mip-c${c}-m${m + 1}` })
          pass.setPipeline(mipPipe)
          pass.setBindGroup(0, mipBinds[writeSet][c][m])
          pass.dispatchWorkgroups((dstW + 3) >> 2, (dstH + 3) >> 2, (dstD + 3) >> 2)
          pass.end()
        }
      }

      curOrigins = nextOrigins
      casCurIdx = writeSet
      casValid = true
      injectCalls++
    },

    traceAndDenoise(encoder, input, timing) {
      if (destroyed) throw new Error('VoxelGIPass was destroyed')

      const allocW = Math.max(1, Math.round((input.allocSize ?? input.renderSize)[0]))
      const allocH = Math.max(1, Math.round((input.allocSize ?? input.renderSize)[1]))
      const renderW = Math.max(1, Math.min(allocW, Math.round(input.renderSize[0])))
      const renderH = Math.max(1, Math.min(allocH, Math.round(input.renderSize[1])))

      ensureCapacity(renderW, renderH)
      const activeRawGi = input.scratchRaw?.view ?? rawGiView
      const activeAtrous1Tex = input.scratchAtrous?.texture ?? atrousTex[1]
      const activeAtrous1View = input.scratchAtrous?.view ?? atrousView[1]
      const lamps = input.lamps
      if (lamps) {
        if (!lampPipes) throw new Error('VoxelGIPass: `lamps` needs `ensureLamps()` to have resolved')
        ensureLampHistory()
      }
      const surfTag = input.surfTag ?? dummySurfTagView
      ensureScreenBinds(input.depth, input.normal, input.velocity, surfTag, activeRawGi, activeAtrous1View)

      const mode: GiTraceMode = input.mode ?? GI_MODE_STOCHASTIC
      const spp: 1 | 2 = input.spp === 2 ? 2 : 1
      const normEnc: GiNormalEncoding = input.normalEncoding ?? GI_NORMAL_SIGNED
      // The lamps leave the second wavelet pass in their output, so it always runs with them.
      const atrousCount = Math.max(lamps ? 2 : 0, Math.min(3, lightBudget().giAtrous, Math.round(input.atrousPasses ?? defaultAtrousPasses)))
      const indScale = Math.max(0, input.indirectScale ?? 1.0)
      const nearDist = input.camera.near ?? NEAR
      const farDist = input.camera.far ?? FAR
      const sunDir = unitVec3(input.sunDir)
      const skyGround: Vec3 = input.sky.ground ?? [
        input.sky.horizon[0] * 0.22,
        input.sky.horizon[1] * 0.22,
        input.sky.horizon[2] * 0.22,
      ]
      const sunGlow = Math.max(0, input.sky.sunGlow ?? 0)
      const maxRayDist = Math.max(dimX, dimY, dimZ) * cascadeVoxelCells[2] * 0.5

      const doReset = !historyValid || !!input.reset
      if (doReset) resets++

      // ── Write Pass 3 (trace) uniforms ──────────────────────────────────────
      traceF32[0] = renderW
      traceF32[1] = renderH
      traceF32[2] = 1 / renderW
      traceF32[3] = 1 / renderH

      traceF32[4] = allocW
      traceF32[5] = allocH
      traceF32[6] = 1 / allocW
      traceF32[7] = 1 / allocH

      // Subtract a base that is a whole number of every cascade's toroidal period in f64 (#397, #407)
      // so screen-space worldPos reconstruction, solid-voxel escape, VCT, and DDA all stay local
      // while toroidal addresses remain identical (cascade origins shift by whole wraps).
      for (let a = 0; a < 3; a++) {
        traceBase[a] = tracePeriod[a] > 0 ? Math.floor(input.camera.eye[a] / tracePeriod[a]) * tracePeriod[a] : 0
      }
      traceF32[8] = input.camera.eye[0] - traceBase[0]
      traceF32[9] = input.camera.eye[1] - traceBase[1]
      traceF32[10] = input.camera.eye[2] - traceBase[2]
      traceF32[11] = nearDist

      traceF32[12] = input.camera.forward[0]
      traceF32[13] = input.camera.forward[1]
      traceF32[14] = input.camera.forward[2]
      traceF32[15] = farDist

      traceF32[16] = input.camera.right[0]
      traceF32[17] = input.camera.right[1]
      traceF32[18] = input.camera.right[2]
      traceF32[19] = input.camera.tanHalf

      traceF32[20] = input.camera.up[0]
      traceF32[21] = input.camera.up[1]
      traceF32[22] = input.camera.up[2]
      traceF32[23] = input.camera.aspect

      traceU32[24] = dimX
      traceU32[25] = dimY
      traceU32[26] = dimZ
      traceU32[27] = frames

      traceU32[28] = mode
      traceU32[29] = spp
      traceU32[30] = 48
      traceU32[31] = normEnc

      for (let c = 0; c < GI_CASCADE_COUNT; c++) {
        const base = 32 + c * 4
        traceI32[base] = curOrigins[c][0] - traceBase[0] / cascadeVoxelCells[c]
        traceI32[base + 1] = curOrigins[c][1] - traceBase[1] / cascadeVoxelCells[c]
        traceI32[base + 2] = curOrigins[c][2] - traceBase[2] / cascadeVoxelCells[c]
        traceI32[base + 3] = casValid ? 1 : 0
      }

      traceF32[44] = cascadeVoxelCells[0]
      traceF32[45] = cascadeVoxelCells[1]
      traceF32[46] = cascadeVoxelCells[2]
      traceF32[47] = maxRayDist

      traceF32[48] = input.sky.zenith[0]
      traceF32[49] = input.sky.zenith[1]
      traceF32[50] = input.sky.zenith[2]
      traceF32[51] = sunGlow

      traceF32[52] = input.sky.horizon[0]
      traceF32[53] = input.sky.horizon[1]
      traceF32[54] = input.sky.horizon[2]
      traceF32[55] = indScale

      traceF32[56] = skyGround[0]
      traceF32[57] = skyGround[1]
      traceF32[58] = skyGround[2]
      traceF32[59] = 0

      traceF32[60] = sunDir[0]
      traceF32[61] = sunDir[1]
      traceF32[62] = sunDir[2]
      traceF32[63] = 0

      device.queue.writeBuffer(traceUbo, 0, traceRaw)

      writeDenoise(input, renderW, renderH, normEnc, atrousCount, doReset, lamps, true)

      const gx = (renderW + 7) >> 3
      const gy = (renderH + 7) >> 3

      // Pass 3: cs_trace_gi
      const tracePass = encoder.beginComputePass(
        timing?.trace ? { label: 'gi-trace', timestampWrites: timing.trace } : { label: 'gi-trace' },
      )
      tracePass.setPipeline(tracePipe)
      tracePass.setBindGroup(0, traceBinds![casCurIdx])
      tracePass.dispatchWorkgroups(gx, gy)
      tracePass.end()

      const outView = encodeDenoise(encoder, renderW, renderH, atrousCount, lamps ? ensureLampBinds(input.depth, input.normal, input.velocity, surfTag, activeRawGi, activeAtrous1View, lamps) : null, activeAtrous1Tex, activeAtrous1View, timing)
      historyValid = true
      lampHistoryValid = lamps !== undefined
      lastMode = mode
      frames++
      return outView
    },

    get lampsReady() { return lampPipes !== null },

    ensureLamps() {
      if (destroyed || lampPipes) return Promise.resolve(lampPipes !== null)
      lampPipesLoading ??= makeLampPipes().finally(() => { lampPipesLoading = null })
      return lampPipesLoading
    },

    denoiseLamps(encoder, input) {
      if (destroyed) throw new Error('VoxelGIPass was destroyed')
      if (!lampPipes) throw new Error('VoxelGIPass.denoiseLamps needs `ensureLamps()` to have resolved')
      const allocSize = input.allocSize ?? input.renderSize
      const renderW = Math.max(1, Math.min(Math.round(allocSize[0]), Math.round(input.renderSize[0])))
      const renderH = Math.max(1, Math.min(Math.round(allocSize[1]), Math.round(input.renderSize[1])))
      ensureCapacity(renderW, renderH)
      ensureLampHistory()
      const atrous1Tex = input.scratchAtrous?.texture ?? atrousTex[1]
      const atrous1View = input.scratchAtrous?.view ?? atrousView[1]
      const binds = ensureLampBinds(input.depth, input.normal, input.velocity, input.surfTag ?? dummySurfTagView, input.zeroGi, atrous1View, input.lamps)
      writeDenoise(input, renderW, renderH, input.normalEncoding ?? GI_NORMAL_SIGNED, 2, true, input.lamps, false)
      encodeDenoise(encoder, renderW, renderH, 2, binds, atrous1Tex, atrous1View)
      // The GI's half of the history holds the zeros it was given.
      historyValid = false
      lampHistoryValid = true
    },

    reset() {
      historyValid = false
      lampHistoryValid = false
      prevCamValid = false
      casValid = false
      prevRenderW = 0
      prevRenderH = 0
    },

    stats() {
      return {
        reallocs,
        frames,
        injectCalls,
        resets,
        historyValid,
        capacity: [capW, capH],
        renderSize: [lastRenderW, lastRenderH],
        cascadeSize,
        cascadeVoxelCells,
        demand: demandStatsNow(),
        cascadeOrigins: [
          [curOrigins[0][0], curOrigins[0][1], curOrigins[0][2]],
          [curOrigins[1][0], curOrigins[1][1], curOrigins[1][2]],
          [curOrigins[2][0], curOrigins[2][1], curOrigins[2][2]],
        ],
        mode: lastMode,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      for (let s = 0; s < 2; s++) {
        for (let c = 0; c < GI_CASCADE_COUNT; c++) {
          casTex[s][c].destroy()
        }
        facesBuf[s].destroy()
      }
      for (const b of injectUbos) b.destroy()
      for (const b of [demandMarks, demandState, demandList, demandStatsBuf, demandStatsRead, demandIndirectBuf, markUbo, specularUbo]) b.destroy()
      markBind = null
      markDepth = null
      for (const b of mipUbos) b.destroy()
      traceUbo.destroy()
      temporalUbo.destroy()
      for (const b of atrousUbos) b.destroy()
      rawGiTex.destroy()
      histGiTex[0].destroy(); histGiTex[1].destroy()
      histMomTex[0].destroy(); histMomTex[1].destroy()
      prevGeomTex[0].destroy(); prevGeomTex[1].destroy()
      surfTagHistTex[0].destroy(); surfTagHistTex[1].destroy()
      dummySurfTagTex.destroy()
      atrousTex[0].destroy(); atrousTex[1].destroy()
      invalidateScreenCaches()
      for (const slot of injectCache) {
        slot.albedo = null
        slot.emissive = null
        slot.binds = null
      }
    },
  }

  return self
}
