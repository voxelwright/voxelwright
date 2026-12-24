// Standalone WebGPU ReSTIR-DI (Spatiotemporal Reservoir Resampling for Direct Illumination,
// Bitterli et al. SIGGRAPH 2020 — Voxel MegaLights) compute engine (#165).
//
// Evaluates hundreds of dynamic point & spot lights with 1 shadow ray per pixel per frame,
// zero light bleed through solid occluders, soft area-light penumbras, and zero-GC persistent
// buffers across dynamic resolution scaling:
//
//   Pass 1 (`cs_ris_initial`, @workgroup_size(8, 8)):
//     - Reconstructs world position, normal, and linear depth from the G-Buffer (reversed-Z `depth32float`,
//       world/view normal, albedo, roughness/metallic) and snapshots `(worldNormal, linearDepth)`
//       into an internal ping-pong `rgba32float` geometry buffer for temporal/spatial validation.
//     - Draws `M_candidates` (default 16) candidate lights from either an optional 3D frustum
//       cluster grid (`lights-cluster.ts` layout), an O(1) power-weighted Vose alias table, or
//       uniform sampling over the 64-byte `ClusterLight` storage array.
//     - Evaluates GGX target PDF `p_hat(x, y) = luma(BRDF_GGX(x, y) * Li(x, y))` with Weighted
//       Reservoir Sampling (WRS), then traces 1 shadow visibility ray (with disk jitter over
//       `sourceRadius` for soft penumbras) and zeros `W` if occluded.
//
//   Pass 2 (`cs_temporal_reuse`, @workgroup_size(8, 8)):
//     - Reprojects via `rg16float` motion vectors (`prevUV = curUV + vel`), validates geometric
//       similarity against the previous frame (`|expectedPrevZ - prevZ|/expectedPrevZ < 0.05`
//       and `dot(n, prevN) > 0.90`), detects moving lights via the 24-bit light hash packed in
//       `ageFlags`, clamps `M_prev <= M_max` (default 20), and combines current + temporal
//       reservoirs with exact unbiased pairwise/Talbot MIS weights.
//
//   Pass 3 (`cs_spatial_reuse_and_shade`, @workgroup_size(8, 8)):
//     - Samples `k` (default 4) stratified disk neighbors within radius `R` (default 18 px)
//       passing plane/depth, normal, and roughness similarity checks.
//     - Combines valid neighbor reservoirs via exact unbiased Pairwise MIS (preventing edge-bleed
//       fireflies), traces 1 visibility validation ray whenever adopting a spatial neighbor's
//       light (eliminating shadow smearing across corners), and outputs linear HDR direct
//       illumination into a persistent `rgba16float` (`STORAGE_BINDING | TEXTURE_BINDING`) target.
//
// Units: 1 cell = 0.1 m (10 cells = 1 m), matching lights.ts, lights-cluster.ts, march.ts, gpu.ts.
// Screen UV: (0, 0) top-left -> (1, 1) bottom-right.
import { FAR, NEAR, shader } from '../probe/gpu.ts'
import { dtBlendAlpha, dtSampleCap } from './taa-config.ts'
import { DENOISE_ALPHA_60HZ } from './lamp-fold.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'
import {
  RESTIR_ALIAS_BYTES,
  RESTIR_LIGHT_BYTES,
  RESTIR_RESERVOIR_BYTES,
  type RestirVec3,
} from './restir-lights.ts'
import {
  DEFAULT_OCCLUSION_WGSL,
  FLAG_ENABLE_SPATIAL,
  FLAG_ENABLE_TEMPORAL,
  FLAG_HAS_HISTORY,
  FLAG_LOD_DISOCC_AWARE,
  FLAG_SCENE_EVAL,
  FLAG_USE_ALIAS,
  FLAG_USE_CLUSTERS,
  FLAG_VIEW_NORMALS,
  buildRisInitialWgsl,
  buildTemporalReuseWgsl,
} from './restir-wgsl.ts'
import {
  buildSceneDenoiseAtrousWgsl,
  buildSceneDenoiseTempWgsl,
  buildSpatialShadeWgsl,
} from './restir-spatial-wgsl.ts'
export { NIGHT_SURFACE_WGSL } from './march-shade-wgsl.ts'
export { RESTIR_STRUCTS_WGSL } from './restir-wgsl.ts'
export {
  RESTIR_ALIAS_BYTES,
  RESTIR_INVALID_LIGHT,
  RESTIR_LIGHT_BYTES,
  RESTIR_RESERVOIR_BYTES,
  buildLightAliasTable,
  createRestirLightBuffer,
  type RestirLightBuffer,
  type RestirVec3,
} from './restir-lights.ts'

export const DEFAULT_RESTIR_MAX_SIZE: readonly [number, number] = [1280, 720]
export const DEFAULT_RESTIR_CANDIDATES = 16
export const DEFAULT_RESTIR_MAX_TEMPORAL_M = 20
export { DENOISE_ALPHA_60HZ } from './lamp-fold.ts'
export const DEFAULT_RESTIR_SPATIAL_NEIGHBORS = 4
export const DEFAULT_RESTIR_SPATIAL_RADIUS = 18
export const DEFAULT_RESTIR_SHADOW_BIAS = 0.15

const RESTIR_MAX_EDIT_REGIONS = 4
const PARAMS_BYTES = 22 * 16 // 22 x vec4 (352 bytes: 18 base + 4 editRegions)

const RIS_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-ris-initial' }
const TEMPORAL_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-temporal-reuse' }
const SPATIAL_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-spatial-shade' }
const DENOISE_TEMP_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-denoise-temp' }
const DENOISE_1_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-denoise-1' }
const DENOISE_2_PASS_DESC: GPUComputePassDescriptor = { label: 'restir-denoise-2' }
const EMPTY_EDIT_REGIONS: readonly { readonly centerWorld: RestirVec3; readonly radiusCells: number }[] = []

// The march chooses a profile once. Standalone evaluators retain the public defaults.
const SCENE_SAMPLING = {
  desktop: { initialCandidates: 12, maxTemporalM: 20, spatialNeighbors: 3, spatialRadius: 10 },
  phone: { initialCandidates: 8, maxTemporalM: 12, spatialNeighbors: 2, spatialRadius: 12 },
} as const

export interface RestirDIOptions {
  /** Scene sampling defaults. Explicit creation and then per-dispatch values take precedence. */
  readonly samplingProfile?: keyof typeof SCENE_SAMPLING
  /** Persistent maximum render resolution `[width, height]` (default `[1280, 720]`). */
  readonly maxSize?: readonly [number, number]
  /** Initial RIS candidate draws per pixel in Pass 1 (default `16`, clamped `[1, 64]`). */
  readonly initialCandidates?: number
  /** Temporal confidence cap `M_max` in 60 Hz frames (default `20`); above 60 Hz it grows to the same wall-clock window, clamped `[1, 64]`. */
  readonly maxTemporalM?: number
  /** Number of spatial disk neighbors in Pass 3 (default `4`, clamped `[0, 8]`). */
  readonly spatialNeighbors?: number
  /** Spatial reuse disk radius in pixels (default `18`, clamped `[1, 64]`). */
  readonly spatialRadius?: number
  /** Shadow ray origin normal bias in cells (default `0.15` = 1.5 cm). */
  readonly shadowBias?: number
  /** Coordinate space of `input.normal` (`'world'` default, or `'view'`). */
  readonly normalSpace?: 'world' | 'view'
  /** Shading evaluator: `'physical'` (default standalone GGX) or `'scene'` (calibrated to `lights.ts` + demodulated diffuse/spec output). */
  readonly evalMode?: 'physical' | 'scene'
  /** Custom WGSL snippet providing `fn traceShadowRay(origin: vec3f, dir: vec3f, maxDist: f32) -> f32`. */
  readonly occlusionWgsl?: string
  /** Optional `@group(1)` bind group layout for resources used by `occlusionWgsl`. */
  readonly occlusionBindGroupLayout?: GPUBindGroupLayout
  /** Skip full-size private scratch allocations when Render Graph supplies aliased `scratchA`/`scratchB` views in `scene` mode (#1495). */
  readonly skipPrivateScratch?: boolean
}

export interface RestirCamera {
  readonly eye: RestirVec3
  readonly forward: RestirVec3
  readonly right: RestirVec3
  readonly up: RestirVec3
  readonly tanHalf: number
  readonly aspect: number
  /** Depth near plane in cells matching reversed-Z `depth32float` (default `NEAR = 1`). */
  readonly near?: number
  /** Depth far clamp in cells matching reversed-Z `depth32float` (default `FAR = 100000`). */
  readonly far?: number
  /** Optional sub-pixel jitter `[jx, jy]` in render pixels (default `[0, 0]`). */
  readonly jitter?: readonly [number, number]
}

export interface RestirClusterInput {
  readonly gridBuffer: GPUBuffer
  readonly indexBuffer: GPUBuffer
  readonly dims?: readonly [number, number, number]
  readonly zNear?: number
  readonly zFar?: number
  readonly indexPoolCapacity?: number
}

export interface RestirDispatchInput {
  /** Reversed-Z scene depth, `depth32float` or `r32float`: the shader reads it as `unfilterable-float`. */
  readonly depth: GPUTextureView
  readonly normal: GPUTextureView
  readonly albedo: GPUTextureView
  readonly material: GPUTextureView
  readonly velocity: GPUTextureView
  readonly lightsBuffer: GPUBuffer
  readonly lightCount: number
  readonly aliasBuffer?: GPUBuffer
  readonly cluster?: RestirClusterInput
  readonly occlusionBindGroup?: GPUBindGroup
  readonly camera: RestirCamera
  readonly renderSize: readonly [number, number]
  readonly anchor?: RestirVec3
  readonly reset?: boolean
  readonly initialCandidates?: number
  readonly maxTemporalM?: number
  readonly spatialNeighbors?: number
  readonly spatialRadius?: number
  readonly enableTemporal?: boolean
  readonly enableSpatial?: boolean
  readonly shadowBias?: number
  readonly wetness?: number
  readonly frameIndex?: number
  /** Seconds since the last rendered frame (not scaled by slow motion); a 60 Hz frame when left out. The temporal M cap and the denoise EMA follow it. */
  readonly dt?: number
  /**
   * `scene` mode: where the denoiser's last pass writes the diffuse and specular light, in place of its own output
   * textures (#1681): two `rgba16float` 2D views with `STORAGE_BINDING`, such as the two layers of the array the march
   * shades from, so the light lands there without a copy. `outputTexture` and `specOutputTexture` are then not written.
   */
  readonly outputLayers?: { readonly diffuse: GPUTextureView; readonly specular: GPUTextureView }
  /** Render Graph aliased transient scratch view A (reused across `outputTex` & `denoiseTmpTex` in `scene` mode, #1495). */
  readonly scratchA?: GPUTextureView
  /** Render Graph aliased transient scratch view B (reused across `specOutputTex` & `denoiseSpecTmpTex` in `scene` mode, #1495). */
  readonly scratchB?: GPUTextureView
  /**
   * `scene` mode: stop after spatial reuse and leave the raw pair for another denoiser (#2646, slice R3a). `scratchA`
   * (or `outputTexture`) then holds diffuse irradiance with no albedo in `.rgb` and the specular's luminance in `.a`;
   * `scratchB` (or `specOutputTexture`) holds specular radiance already weighted by the BRDF in `.rgb`, and in `.a`
   * 1, or 0 where the pixel's history must be dropped. `outputLayers` is not written.
   */
  readonly rawOutputs?: boolean
  /** Phase 6 (#1768): Enable LOD-transition & disocclusion-aware reservoir reuse + spatial stabilization (default `true`). */
  readonly lodDisocclusionAware?: boolean
  /** Phase 6 (#1768): Up to 4 active destruction / world-edit spheres (world cells, anchor subtracted in f64) invalidating stale temporal history on Frame 0. */
  readonly editRegions?: readonly { readonly centerWorld: RestirVec3; readonly radiusCells: number }[]
}

export interface RestirTimingWrites {
  readonly ris?: GPUComputePassTimestampWrites
  readonly temporal?: GPUComputePassTimestampWrites
  readonly spatialShade?: GPUComputePassTimestampWrites
}

export interface RestirStats {
  /** Last encoded uniform values, including the frame-rate adjusted temporal cap. */
  readonly sampling: Required<Pick<RestirDIOptions, 'initialCandidates' | 'maxTemporalM' | 'spatialNeighbors' | 'spatialRadius'>> | null
  readonly reallocs: number
  readonly frames: number
  readonly resets: number
  readonly historyValid: boolean
  readonly capacity: readonly [number, number]
  readonly renderSize: readonly [number, number]
  readonly lightCount: number
  readonly reservoirBytes: number
}

export interface RestirDIPass {
  /** Dispatches Pass 1 (RIS + shadow ray), Pass 2 (Temporal reuse), and Pass 3 (Spatial reuse + shade). */
  /** `timing` is for a bench alone (#255): the page's own frames leave it out, because on Metal a frame whose ReSTIR passes write timestamps can fail as "Insufficient Memory" and take the device with it. */
  dispatch(encoder: GPUCommandEncoder, input: RestirDispatchInput, timing?: RestirTimingWrites): GPUTextureView
  /** Marks temporal history invalid so the next dispatch starts fresh without blending stale history. */
  reset(): void
  /** Returns allocation, dispatch, and buffer statistics. */
  stats(): RestirStats
  /** Persistent linear HDR `rgba16float` output view (`STORAGE_BINDING | TEXTURE_BINDING`). */
  readonly outputView: GPUTextureView
  /** Underlying `GPUTexture` of `outputView`. */
  readonly outputTexture: GPUTexture
  /** Persistent linear HDR `rgba16float` full-RGB specular output view (scene mode; 1x1 dummy in physical mode). */
  readonly specOutputView: GPUTextureView
  /** Underlying `GPUTexture` of `specOutputView`. */
  readonly specOutputTexture: GPUTexture
  /** Releases all GPU resources owned by this ReSTIR-DI pass. */
  destroy(): void
}

export async function createRestirDI(
  device: GPUDevice,
  options: RestirDIOptions = {},
): Promise<RestirDIPass> {
  const OUTPUT_USAGE =
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.TEXTURE_BINDING |
    GPUTextureUsage.COPY_SRC
  const GEOM_USAGE =
    GPUTextureUsage.STORAGE_BINDING |
    GPUTextureUsage.TEXTURE_BINDING
  const initMax = options.maxSize ?? DEFAULT_RESTIR_MAX_SIZE
  const profile = options.samplingProfile && SCENE_SAMPLING[options.samplingProfile]
  const defaultCandidates = Math.max(1, Math.min(64, Math.round(options.initialCandidates ?? profile?.initialCandidates ?? DEFAULT_RESTIR_CANDIDATES)))
  const defaultMaxM = Math.max(1, Math.min(64, Math.round(options.maxTemporalM ?? profile?.maxTemporalM ?? DEFAULT_RESTIR_MAX_TEMPORAL_M)))
  const defaultSpatialK = Math.max(0, Math.min(8, Math.round(options.spatialNeighbors ?? profile?.spatialNeighbors ?? DEFAULT_RESTIR_SPATIAL_NEIGHBORS)))
  const defaultSpatialRadius = Math.max(1, Math.min(64, options.spatialRadius ?? profile?.spatialRadius ?? DEFAULT_RESTIR_SPATIAL_RADIUS))
  const defaultShadowBias = Math.max(0.001, options.shadowBias ?? DEFAULT_RESTIR_SHADOW_BIAS)
  const viewSpaceNormals = options.normalSpace === 'view'
  const sceneEval = options.evalMode === 'scene'
  const occlusionWgsl = options.occlusionWgsl ?? DEFAULT_OCCLUSION_WGSL
  const hasOcclusionBgl = !!options.occlusionBindGroupLayout

  const [risMod, temporalMod, spatialMod, denoiseTempMod, denoiseAtrousMod] = await Promise.all([
    shader(device, 'restir-ris-initial', buildRisInitialWgsl(occlusionWgsl)),
    shader(device, 'restir-temporal-reuse', buildTemporalReuseWgsl(occlusionWgsl)),
    shader(device, 'restir-spatial-shade', buildSpatialShadeWgsl(occlusionWgsl)),
    sceneEval ? shader(device, 'restir-denoise-temp', buildSceneDenoiseTempWgsl()) : Promise.resolve(null),
    sceneEval ? shader(device, 'restir-denoise-atrous', buildSceneDenoiseAtrousWgsl()) : Promise.resolve(null),
  ])

  const risBgl = device.createBindGroupLayout({
    label: 'restir-ris-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float', viewDimension: '2d' } },
      { binding: 11, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } },
    ],
  })

  const temporalBgl = device.createBindGroupLayout({
    label: 'restir-temporal-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 11, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ],
  })

  const spatialBgl = device.createBindGroupLayout({
    label: 'restir-spatial-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
    ],
  })

  const denoiseTempBgl = sceneEval
    ? device.createBindGroupLayout({
        label: 'restir-denoise-temp-bgl',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 7, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 8, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 9, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 10, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 11, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      })
    : null
  const denoiseAtrousBgl = sceneEval
    ? device.createBindGroupLayout({
        label: 'restir-denoise-atrous-bgl',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
          { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' } },
        ],
      })
    : null

  const occBgls = options.occlusionBindGroupLayout ? [options.occlusionBindGroupLayout] : []
  const [risPipe, temporalPipe, spatialPipe, denoiseTempPipe, denoiseAtrousPipe] = await Promise.all([
    createComputePipelineAsync(device, {
      label: 'restir-ris-initial',
      layout: device.createPipelineLayout({ bindGroupLayouts: [risBgl, ...occBgls] }),
      compute: { module: risMod, entryPoint: 'cs_ris_initial' },
    }, { warmPhase: 'first5m', minTier: 'high' }),
    createComputePipelineAsync(device, {
      label: 'restir-temporal-reuse',
      layout: device.createPipelineLayout({ bindGroupLayouts: [temporalBgl, ...occBgls] }),
      compute: { module: temporalMod, entryPoint: 'cs_temporal_reuse' },
    }, { warmPhase: 'first5m', minTier: 'high' }),
    createComputePipelineAsync(device, {
      label: 'restir-spatial-shade',
      layout: device.createPipelineLayout({ bindGroupLayouts: [spatialBgl, ...occBgls] }),
      compute: { module: spatialMod, entryPoint: 'cs_spatial_reuse_and_shade' },
    }, { warmPhase: 'first5m', minTier: 'high' }),
    sceneEval && denoiseTempBgl && denoiseTempMod
      ? createComputePipelineAsync(device, {
          label: 'restir-denoise-temp',
          layout: device.createPipelineLayout({ bindGroupLayouts: [denoiseTempBgl] }),
          compute: { module: denoiseTempMod, entryPoint: 'cs_restir_denoise_temp' },
        }, { warmPhase: 'first5m', minTier: 'high' })
      : Promise.resolve(null),
    sceneEval && denoiseAtrousBgl && denoiseAtrousMod
      ? createComputePipelineAsync(device, {
          label: 'restir-denoise-atrous',
          layout: device.createPipelineLayout({ bindGroupLayouts: [denoiseAtrousBgl] }),
          compute: { module: denoiseAtrousMod, entryPoint: 'cs_restir_denoise_atrous' },
        }, { warmPhase: 'first5m', minTier: 'high' })
      : Promise.resolve(null),
  ])

  const denoiseCfgUbos: [GPUBuffer, GPUBuffer] | null = sceneEval
    ? [
        device.createBuffer({ label: 'restir-denoise-cfg-1', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
        device.createBuffer({ label: 'restir-denoise-cfg-2', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      ]
    : null
  const denoiseCfgI32 = new Int32Array(4)

  const paramsBuffer = device.createBuffer({
    label: 'restir-params',
    size: PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const paramsRaw = new ArrayBuffer(PARAMS_BYTES)
  const paramsF32 = new Float32Array(paramsRaw)
  const paramsU32 = new Uint32Array(paramsRaw)

  // Tiny dummy storage buffers when optional cluster grid or alias table is omitted.
  const dummyClusterGrid = device.createBuffer({
    label: 'restir-dummy-cluster-grid',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })
  const dummyClusterIndices = device.createBuffer({
    label: 'restir-dummy-cluster-indices',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })
  const dummyAlias = device.createBuffer({
    label: 'restir-dummy-alias',
    size: 16,
    usage: GPUBufferUsage.STORAGE,
  })

  let capW = Math.max(1, Math.round(initMax[0]))
  let capH = Math.max(1, Math.round(initMax[1]))

  const makeReservoirBuf = (label: string, w: number, h: number) =>
    device.createBuffer({
      label,
      size: w * h * RESTIR_RESERVOIR_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    })
  const makeGeomTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba32float', usage: GEOM_USAGE })
  const makeTagTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba8unorm', usage: GEOM_USAGE })
  const makeOutputTex = (w: number, h: number) =>
    device.createTexture({ label: 'restir-output', size: [w, h], format: 'rgba16float', usage: OUTPUT_USAGE })

  const skipPrivateScratch = sceneEval && options.skipPrivateScratch === true
  const scratchW = skipPrivateScratch ? 1 : capW
  const scratchH = skipPrivateScratch ? 1 : capH
  let resInitial = makeReservoirBuf('restir-res-initial', capW, capH)
  let resTemporal: [GPUBuffer, GPUBuffer] = [
    makeReservoirBuf('restir-res-temporal-0', capW, capH),
    makeReservoirBuf('restir-res-temporal-1', capW, capH),
  ]
  let geomTex: [GPUTexture, GPUTexture] = [makeGeomTex('restir-geom-0', capW, capH), makeGeomTex('restir-geom-1', capW, capH)]
  let geomView: [GPUTextureView, GPUTextureView] = [geomTex[0].createView(), geomTex[1].createView()]
  let surfTagTex: [GPUTexture, GPUTexture] = [makeTagTex('restir-tag-0', capW, capH), makeTagTex('restir-tag-1', capW, capH)]
  let surfTagView: [GPUTextureView, GPUTextureView] = [surfTagTex[0].createView(), surfTagTex[1].createView()]
  let outputTex = makeOutputTex(scratchW, scratchH)
  let outputView = outputTex.createView()
  const makeSpecTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba16float', usage: OUTPUT_USAGE })
  let specOutputTex = sceneEval ? makeSpecTex('restir-spec-output', scratchW, scratchH) : makeSpecTex('restir-spec-dummy', 1, 1)
  let specOutputView = specOutputTex.createView()
  const makeDenoiseTex = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba16float', usage: OUTPUT_USAGE })
  let denoiseHistTex: [GPUTexture, GPUTexture] | null = sceneEval
    ? [makeDenoiseTex('restir-denoise-h0', capW, capH), makeDenoiseTex('restir-denoise-h1', capW, capH)]
    : null
  let denoiseHistView: [GPUTextureView, GPUTextureView] | null = denoiseHistTex
    ? [denoiseHistTex[0].createView(), denoiseHistTex[1].createView()]
    : null
  let denoiseTmpTex: GPUTexture | null = sceneEval ? makeDenoiseTex('restir-denoise-tmp', scratchW, scratchH) : null
  let denoiseTmpView: GPUTextureView | null = denoiseTmpTex ? denoiseTmpTex.createView() : null
  let denoiseOutTex: GPUTexture | null = sceneEval ? makeDenoiseTex('restir-denoise-out', capW, capH) : null
  let denoiseOutView: GPUTextureView | null = denoiseOutTex ? denoiseOutTex.createView() : null
  let denoiseSpecHistTex: [GPUTexture, GPUTexture] | null = sceneEval
    ? [makeDenoiseTex('restir-denoise-spec-h0', capW, capH), makeDenoiseTex('restir-denoise-spec-h1', capW, capH)]
    : null
  let denoiseSpecHistView: [GPUTextureView, GPUTextureView] | null = denoiseSpecHistTex
    ? [denoiseSpecHistTex[0].createView(), denoiseSpecHistTex[1].createView()]
    : null
  let denoiseSpecTmpTex: GPUTexture | null = sceneEval ? makeDenoiseTex('restir-denoise-spec-tmp', scratchW, scratchH) : null
  let denoiseSpecTmpView: GPUTextureView | null = denoiseSpecTmpTex ? denoiseSpecTmpTex.createView() : null
  let denoiseSpecOutTex: GPUTexture | null = sceneEval ? makeDenoiseTex('restir-denoise-spec-out', capW, capH) : null
  let denoiseSpecOutView: GPUTextureView | null = denoiseSpecOutTex ? denoiseSpecOutTex.createView() : null

  // Cached bind groups (ping=0 and ping=1) for zero steady-state allocations.
  let cachedRis: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedRisKeyLights: GPUBuffer | null = null
  let cachedRisKeyGrid: GPUBuffer | null = null
  let cachedRisKeyIdx: GPUBuffer | null = null
  let cachedRisKeyAlias: GPUBuffer | null = null
  let cachedRisKeyDepth: GPUTextureView | null = null
  let cachedRisKeyNormal: GPUTextureView | null = null
  let cachedRisKeyAlbedo: GPUTextureView | null = null
  let cachedRisKeyMat: GPUTextureView | null = null

  let cachedTemporal: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedTempKeyLights: GPUBuffer | null = null
  let cachedTempKeyVel: GPUTextureView | null = null
  let cachedTempKeyAlbedo: GPUTextureView | null = null
  let cachedTempKeyMat: GPUTextureView | null = null

  let cachedSpatial: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedSpatKeyLights: GPUBuffer | null = null
  let cachedSpatKeyAlbedo: GPUTextureView | null = null
  let cachedSpatKeyMat: GPUTextureView | null = null

  let cachedDenoiseTemp: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedDenoiseKeyVel: GPUTextureView | null = null
  let cachedDenoiseA1: [GPUBindGroup, GPUBindGroup] | null = null
  let cachedDenoiseA2: [GPUBindGroup, GPUBindGroup] | null = null

  const invalidateBindGroups = () => {
    cachedRis = null
    cachedTemporal = null
    cachedSpatial = null
    cachedDenoiseTemp = null
    cachedDenoiseA1 = null
    cachedDenoiseA2 = null
  }

  let ping: 0 | 1 = 0
  let historyValid = false
  let reallocs = 0
  let frames = 0
  let resets = 0
  let denoiseHistoryStale = false
  let lastRenderW = 0
  let lastRenderH = 0
  let lastLightCount = 0
  let destroyed = false

  // Previous-frame camera state for exact temporal reprojection.
  let prevEyeX = 0, prevEyeY = 0, prevEyeZ = 0, prevTanHalf = 0.57735027
  let prevFwdX = 0, prevFwdY = 0, prevFwdZ = -1, prevAspect = 16 / 9
  let prevRightX = 1, prevRightY = 0, prevRightZ = 0, prevNear = NEAR
  let prevUpX = 0, prevUpY = 1, prevUpZ = 0, prevFar = FAR
  let prevJitterX = 0, prevJitterY = 0

  const ensureCapacity = (w: number, h: number) => {
    if (w <= capW && h <= capH) return
    capW = Math.max(capW, w)
    capH = Math.max(capH, h)
    resInitial.destroy()
    resTemporal[0].destroy()
    resTemporal[1].destroy()
    geomTex[0].destroy()
    geomTex[1].destroy()
    surfTagTex[0].destroy()
    surfTagTex[1].destroy()
    outputTex.destroy()
    if (sceneEval) specOutputTex.destroy()
    if (denoiseHistTex) { denoiseHistTex[0].destroy(); denoiseHistTex[1].destroy() }
    denoiseTmpTex?.destroy()
    denoiseOutTex?.destroy()
    if (denoiseSpecHistTex) { denoiseSpecHistTex[0].destroy(); denoiseSpecHistTex[1].destroy() }
    denoiseSpecTmpTex?.destroy()
    denoiseSpecOutTex?.destroy()
    resInitial = makeReservoirBuf('restir-res-initial', capW, capH)
    resTemporal = [
      makeReservoirBuf('restir-res-temporal-0', capW, capH),
      makeReservoirBuf('restir-res-temporal-1', capW, capH),
    ]
    geomTex = [makeGeomTex('restir-geom-0', capW, capH), makeGeomTex('restir-geom-1', capW, capH)]
    geomView = [geomTex[0].createView(), geomTex[1].createView()]
    surfTagTex = [makeTagTex('restir-tag-0', capW, capH), makeTagTex('restir-tag-1', capW, capH)]
    surfTagView = [surfTagTex[0].createView(), surfTagTex[1].createView()]
    const nextSW = skipPrivateScratch ? 1 : capW
    const nextSH = skipPrivateScratch ? 1 : capH
    outputTex = makeOutputTex(nextSW, nextSH)
    outputView = outputTex.createView()
    if (sceneEval) {
      specOutputTex = makeSpecTex('restir-spec-output', nextSW, nextSH)
      specOutputView = specOutputTex.createView()
      denoiseHistTex = [makeDenoiseTex('restir-denoise-h0', capW, capH), makeDenoiseTex('restir-denoise-h1', capW, capH)]
      denoiseHistView = [denoiseHistTex[0].createView(), denoiseHistTex[1].createView()]
      denoiseTmpTex = makeDenoiseTex('restir-denoise-tmp', nextSW, nextSH)
      denoiseTmpView = denoiseTmpTex.createView()
      denoiseOutTex = makeDenoiseTex('restir-denoise-out', capW, capH)
      denoiseOutView = denoiseOutTex.createView()
      denoiseSpecHistTex = [makeDenoiseTex('restir-denoise-spec-h0', capW, capH), makeDenoiseTex('restir-denoise-spec-h1', capW, capH)]
      denoiseSpecHistView = [denoiseSpecHistTex[0].createView(), denoiseSpecHistTex[1].createView()]
      denoiseSpecTmpTex = makeDenoiseTex('restir-denoise-spec-tmp', nextSW, nextSH)
      denoiseSpecTmpView = denoiseSpecTmpTex.createView()
      denoiseSpecOutTex = makeDenoiseTex('restir-denoise-spec-out', capW, capH)
      denoiseSpecOutView = denoiseSpecOutTex.createView()
    }
    invalidateBindGroups()
    historyValid = false
    reallocs++
  }

  const getRisBindGroups = (
    lightsBuf: GPUBuffer,
    gridBuf: GPUBuffer,
    idxBuf: GPUBuffer,
    aliasBuf: GPUBuffer,
    depth: GPUTextureView,
    normal: GPUTextureView,
    albedo: GPUTextureView,
    material: GPUTextureView,
  ): [GPUBindGroup, GPUBindGroup] => {
    if (
      cachedRis
      && cachedRisKeyLights === lightsBuf
      && cachedRisKeyGrid === gridBuf
      && cachedRisKeyIdx === idxBuf
      && cachedRisKeyAlias === aliasBuf
      && cachedRisKeyDepth === depth
      && cachedRisKeyNormal === normal
      && cachedRisKeyAlbedo === albedo
      && cachedRisKeyMat === material
    ) {
      return cachedRis
    }
    cachedRisKeyLights = lightsBuf
    cachedRisKeyGrid = gridBuf
    cachedRisKeyIdx = idxBuf
    cachedRisKeyAlias = aliasBuf
    cachedRisKeyDepth = depth
    cachedRisKeyNormal = normal
    cachedRisKeyAlbedo = albedo
    cachedRisKeyMat = material
    const make = (currIdx: 0 | 1) =>
      device.createBindGroup({
        label: `restir-ris-bg-${currIdx}`,
        layout: risBgl,
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: { buffer: lightsBuf } },
          { binding: 2, resource: { buffer: gridBuf } },
          { binding: 3, resource: { buffer: idxBuf } },
          { binding: 4, resource: { buffer: aliasBuf } },
          { binding: 5, resource: depth },
          { binding: 6, resource: normal },
          { binding: 7, resource: albedo },
          { binding: 8, resource: material },
          { binding: 9, resource: { buffer: resInitial } },
          { binding: 10, resource: geomView[currIdx] },
          { binding: 11, resource: surfTagView[currIdx] },
        ],
      })
    cachedRis = [make(0), make(1)]
    return cachedRis
  }

  const getTemporalBindGroups = (
    lightsBuf: GPUBuffer,
    velocity: GPUTextureView,
    albedo: GPUTextureView,
    material: GPUTextureView,
  ): [GPUBindGroup, GPUBindGroup] => {
    if (
      cachedTemporal
      && cachedTempKeyLights === lightsBuf
      && cachedTempKeyVel === velocity
      && cachedTempKeyAlbedo === albedo
      && cachedTempKeyMat === material
    ) {
      return cachedTemporal
    }
    cachedTempKeyLights = lightsBuf
    cachedTempKeyVel = velocity
    cachedTempKeyAlbedo = albedo
    cachedTempKeyMat = material
    const make = (currIdx: 0 | 1) => {
      const prevIdx: 0 | 1 = currIdx === 0 ? 1 : 0
      return device.createBindGroup({
        label: `restir-temporal-bg-${currIdx}`,
        layout: temporalBgl,
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: { buffer: lightsBuf } },
          { binding: 2, resource: { buffer: resInitial } },
          { binding: 3, resource: { buffer: resTemporal[prevIdx] } },
          { binding: 4, resource: { buffer: resTemporal[currIdx] } },
          { binding: 5, resource: geomView[currIdx] },
          { binding: 6, resource: geomView[prevIdx] },
          { binding: 7, resource: velocity },
          { binding: 8, resource: albedo },
          { binding: 9, resource: material },
          { binding: 10, resource: surfTagView[currIdx] },
          { binding: 11, resource: surfTagView[prevIdx] },
        ],
      })
    }
    cachedTemporal = [make(0), make(1)]
    return cachedTemporal
  }

  let cachedSpatKeyScratchA: GPUTextureView | null = null
  let cachedSpatKeyScratchB: GPUTextureView | null = null
  let cachedDenoiseKeyScratchA: GPUTextureView | null = null
  let cachedDenoiseKeyScratchB: GPUTextureView | null = null
  let cachedDenoiseKeyOut: GPUTextureView | null = null
  let cachedDenoiseKeySpecOut: GPUTextureView | null = null

  const getSpatialBindGroups = (
    lightsBuf: GPUBuffer,
    albedo: GPUTextureView,
    material: GPUTextureView,
    activeOut: GPUTextureView,
    activeSpecOut: GPUTextureView,
  ): [GPUBindGroup, GPUBindGroup] => {
    if (
      cachedSpatial
      && cachedSpatKeyLights === lightsBuf
      && cachedSpatKeyAlbedo === albedo
      && cachedSpatKeyMat === material
      && cachedSpatKeyScratchA === activeOut
      && cachedSpatKeyScratchB === activeSpecOut
    ) {
      return cachedSpatial
    }
    cachedSpatKeyLights = lightsBuf
    cachedSpatKeyAlbedo = albedo
    cachedSpatKeyMat = material
    cachedSpatKeyScratchA = activeOut
    cachedSpatKeyScratchB = activeSpecOut
    const make = (currIdx: 0 | 1) =>
      device.createBindGroup({
        label: `restir-spatial-bg-${currIdx}`,
        layout: spatialBgl,
        entries: [
          { binding: 0, resource: { buffer: paramsBuffer } },
          { binding: 1, resource: { buffer: lightsBuf } },
          { binding: 2, resource: { buffer: resTemporal[currIdx] } },
          { binding: 3, resource: geomView[currIdx] },
          { binding: 4, resource: albedo },
          { binding: 5, resource: material },
          { binding: 6, resource: activeOut },
          { binding: 7, resource: activeSpecOut },
        ],
      })
    cachedSpatial = [make(0), make(1)]
    return cachedSpatial
  }

  const getDenoiseBindGroups = (
    velocity: GPUTextureView,
    activeOut: GPUTextureView,
    activeSpecOut: GPUTextureView,
    activeTmp: GPUTextureView,
    activeSpecTmp: GPUTextureView,
    layers: RestirDispatchInput['outputLayers'],
  ) => {
    if (!denoiseTempBgl || !denoiseAtrousBgl || !denoiseHistView || !denoiseTmpView || !denoiseOutView || !denoiseSpecHistView || !denoiseSpecTmpView || !denoiseSpecOutView || !denoiseCfgUbos) return null
    const scratchChanged = cachedDenoiseKeyScratchA !== activeOut || cachedDenoiseKeyScratchB !== activeSpecOut
    if (scratchChanged) {
      cachedDenoiseKeyScratchA = activeOut
      cachedDenoiseKeyScratchB = activeSpecOut
      cachedDenoiseTemp = null
      cachedDenoiseA1 = null
      cachedDenoiseA2 = null
    }
    if (!cachedDenoiseTemp || cachedDenoiseKeyVel !== velocity) {
      cachedDenoiseKeyVel = velocity
      const makeT = (currIdx: 0 | 1) => {
        const prevIdx: 0 | 1 = currIdx === 0 ? 1 : 0
        return device.createBindGroup({
          label: `restir-denoise-temp-bg-${currIdx}`,
          layout: denoiseTempBgl,
          entries: [
            { binding: 0, resource: { buffer: paramsBuffer } },
            { binding: 1, resource: activeOut },
            { binding: 2, resource: denoiseHistView![prevIdx] },
            { binding: 3, resource: geomView[currIdx] },
            { binding: 4, resource: geomView[prevIdx] },
            { binding: 5, resource: velocity },
            { binding: 6, resource: denoiseHistView![currIdx] },
            { binding: 7, resource: surfTagView[currIdx] },
            { binding: 8, resource: surfTagView[prevIdx] },
            { binding: 9, resource: activeSpecOut },
            { binding: 10, resource: denoiseSpecHistView![prevIdx] },
            { binding: 11, resource: denoiseSpecHistView![currIdx] },
          ],
        })
      }
      cachedDenoiseTemp = [makeT(0), makeT(1)]
    }
    if (!cachedDenoiseA1) {
      const makeA1 = (currIdx: 0 | 1) =>
        device.createBindGroup({
          label: `restir-denoise-a1-bg-${currIdx}`,
          layout: denoiseAtrousBgl,
          entries: [
            { binding: 0, resource: { buffer: denoiseCfgUbos[0] } },
            { binding: 1, resource: denoiseHistView![currIdx] },
            { binding: 2, resource: geomView[currIdx] },
            { binding: 3, resource: activeTmp },
            { binding: 4, resource: surfTagView[currIdx] },
            { binding: 5, resource: denoiseSpecHistView![currIdx] },
            { binding: 6, resource: activeSpecTmp },
          ],
        })
      cachedDenoiseA1 = [makeA1(0), makeA1(1)]
    }
    const finalOut = layers?.diffuse ?? denoiseOutView!
    const finalSpecOut = layers?.specular ?? denoiseSpecOutView!
    if (!cachedDenoiseA2 || cachedDenoiseKeyOut !== finalOut || cachedDenoiseKeySpecOut !== finalSpecOut) {
      cachedDenoiseKeyOut = finalOut
      cachedDenoiseKeySpecOut = finalSpecOut
      const makeA2 = (currIdx: 0 | 1) =>
        device.createBindGroup({
          label: `restir-denoise-a2-bg-${currIdx}`,
          layout: denoiseAtrousBgl,
          entries: [
            { binding: 0, resource: { buffer: denoiseCfgUbos[1] } },
            { binding: 1, resource: activeTmp },
            { binding: 2, resource: geomView[currIdx] },
            { binding: 3, resource: finalOut },
            { binding: 4, resource: surfTagView[currIdx] },
            { binding: 5, resource: activeSpecTmp },
            { binding: 6, resource: finalSpecOut },
          ],
        })
      cachedDenoiseA2 = [makeA2(0), makeA2(1)]
    }
    return { temp: cachedDenoiseTemp, a1: cachedDenoiseA1, a2: cachedDenoiseA2 }
  }

  return {
    get outputView() { return denoiseOutView ?? outputView },
    get outputTexture() { return denoiseOutTex ?? outputTex },
    get specOutputView() { return denoiseSpecOutView ?? specOutputView },
    get specOutputTexture() { return denoiseSpecOutTex ?? specOutputTex },

    dispatch(encoder, input, timing) {
      if (destroyed) throw new Error('RestirDIPass was destroyed')
      if (hasOcclusionBgl && !input.occlusionBindGroup) {
        throw new Error('RestirDIPass: occlusionBindGroup is required when occlusionBindGroupLayout is configured')
      }

      const renderW = Math.max(1, Math.round(input.renderSize[0]))
      const renderH = Math.max(1, Math.round(input.renderSize[1]))
      ensureCapacity(renderW, renderH)

      const doReset = !historyValid || !!input.reset
      if (doReset) resets++

      const cam = input.camera
      const ax = input.anchor?.[0] ?? 0
      const ay = input.anchor?.[1] ?? 0
      const az = input.anchor?.[2] ?? 0
      const eyeX = cam.eye[0] - ax
      const eyeY = cam.eye[1] - ay
      const eyeZ = cam.eye[2] - az

      const fl = Math.hypot(cam.forward[0], cam.forward[1], cam.forward[2]) || 1
      const rl = Math.hypot(cam.right[0], cam.right[1], cam.right[2]) || 1
      const ul = Math.hypot(cam.up[0], cam.up[1], cam.up[2]) || 1
      const fwdX = cam.forward[0] / fl, fwdY = cam.forward[1] / fl, fwdZ = cam.forward[2] / fl
      const rightX = cam.right[0] / rl, rightY = cam.right[1] / rl, rightZ = cam.right[2] / rl
      const upX = cam.up[0] / ul, upY = cam.up[1] / ul, upZ = cam.up[2] / ul
      const zNear = cam.near ?? NEAR
      const zFar = cam.far ?? FAR
      const jx = cam.jitter?.[0] ?? 0
      const jy = cam.jitter?.[1] ?? 0

      if (doReset) {
        prevEyeX = cam.eye[0]; prevEyeY = cam.eye[1]; prevEyeZ = cam.eye[2]; prevTanHalf = cam.tanHalf
        prevFwdX = fwdX; prevFwdY = fwdY; prevFwdZ = fwdZ; prevAspect = cam.aspect
        prevRightX = rightX; prevRightY = rightY; prevRightZ = rightZ; prevNear = zNear
        prevUpX = upX; prevUpY = upY; prevUpZ = upZ; prevFar = zFar
        prevJitterX = jx; prevJitterY = jy
        lastRenderW = renderW; lastRenderH = renderH
      }

      const candidates = Math.max(1, Math.min(64, Math.round(input.initialCandidates ?? defaultCandidates)))
      // M_max and the denoise EMA are tuned in 60 Hz frames. The EMA is held to the same wall-clock time constant at any
      // rate. M_max grows to the same window above 60 Hz and keeps its 60 Hz count below: moving lights already drop
      // their history by their hash, so a smaller cap at 30 fps would only add noise.
      const dt = input.dt ?? 0
      const m60 = input.maxTemporalM ?? defaultMaxM
      const maxTemporalM = Math.max(1, Math.min(64, Math.round(Math.max(m60, dtSampleCap(m60, dt)))))
      const rawOutputs = sceneEval && input.rawOutputs === true
      // The denoiser's own history stood still while its passes were skipped: its first frame back takes the new light whole.
      const denoiseAlpha = denoiseHistoryStale ? 1 : dtBlendAlpha(DENOISE_ALPHA_60HZ, dt)
      denoiseHistoryStale = rawOutputs
      const spatialNeighbors = Math.max(0, Math.min(8, Math.round(input.spatialNeighbors ?? defaultSpatialK)))
      const spatialRadius = Math.max(1, Math.min(64, input.spatialRadius ?? defaultSpatialRadius))
      const shadowBias = Math.max(0.001, input.shadowBias ?? defaultShadowBias)
      const wetness = Math.max(0, Math.min(1, input.wetness ?? 0))
      const enableTemporal = input.enableTemporal ?? true
      const enableSpatial = input.enableSpatial ?? true
      const useClusters = !!input.cluster
      const useAlias = !useClusters && !!input.aliasBuffer
      const lightCount = Math.max(0, input.lightCount | 0)
      const frameIdx = (input.frameIndex ?? frames) >>> 0

      const clusterX = input.cluster?.dims?.[0] ?? 16
      const clusterY = input.cluster?.dims?.[1] ?? 9
      const clusterZ = input.cluster?.dims?.[2] ?? 24
      const clusterZNear = Math.max(1e-3, input.cluster?.zNear ?? 5.0)
      const clusterZFar = Math.max(clusterZNear + 1.0, input.cluster?.zFar ?? 4000.0)
      const clusterZScale = clusterZ / Math.log(clusterZFar / clusterZNear)
      const clusterPoolCap = input.cluster?.indexPoolCapacity ?? (clusterX * clusterY * clusterZ * 32)

      let flags = 0
      if (!doReset) flags |= FLAG_HAS_HISTORY
      if (enableTemporal) flags |= FLAG_ENABLE_TEMPORAL
      if (enableSpatial) flags |= FLAG_ENABLE_SPATIAL
      if (useAlias) flags |= FLAG_USE_ALIAS
      if (useClusters) flags |= FLAG_USE_CLUSTERS
      if (viewSpaceNormals) flags |= FLAG_VIEW_NORMALS
      if (sceneEval) flags |= FLAG_SCENE_EVAL
      if (input.lodDisocclusionAware ?? sceneEval) flags |= FLAG_LOD_DISOCC_AWARE

      // Pack 272-byte RestirParams uniform buffer (zero GC).
      // Express previous eye relative to the CURRENT anchor so temporal reprojection never breaks on 64-cell anchor hops.
      paramsF32[0] = eyeX; paramsF32[1] = eyeY; paramsF32[2] = eyeZ; paramsF32[3] = cam.tanHalf
      paramsF32[4] = fwdX; paramsF32[5] = fwdY; paramsF32[6] = fwdZ; paramsF32[7] = cam.aspect
      paramsF32[8] = rightX; paramsF32[9] = rightY; paramsF32[10] = rightZ; paramsF32[11] = zNear
      paramsF32[12] = upX; paramsF32[13] = upY; paramsF32[14] = upZ; paramsF32[15] = zFar

      paramsF32[16] = prevEyeX - ax; paramsF32[17] = prevEyeY - ay; paramsF32[18] = prevEyeZ - az; paramsF32[19] = prevTanHalf
      paramsF32[20] = prevFwdX; paramsF32[21] = prevFwdY; paramsF32[22] = prevFwdZ; paramsF32[23] = prevAspect
      paramsF32[24] = prevRightX; paramsF32[25] = prevRightY; paramsF32[26] = prevRightZ; paramsF32[27] = prevNear
      paramsF32[28] = prevUpX; paramsF32[29] = prevUpY; paramsF32[30] = prevUpZ; paramsF32[31] = prevFar

      paramsF32[32] = renderW; paramsF32[33] = renderH; paramsF32[34] = 1 / renderW; paramsF32[35] = 1 / renderH
      paramsF32[36] = lastRenderW; paramsF32[37] = lastRenderH; paramsF32[38] = 1 / lastRenderW; paramsF32[39] = 1 / lastRenderH
      paramsF32[40] = jx; paramsF32[41] = jy; paramsF32[42] = prevJitterX; paramsF32[43] = prevJitterY
      paramsF32[44] = shadowBias; paramsF32[45] = spatialRadius; paramsF32[46] = clusterZNear; paramsF32[47] = clusterZFar
      paramsF32[48] = clusterZScale; paramsF32[49] = wetness; paramsF32[50] = denoiseAlpha; paramsF32[51] = 0

      paramsU32[52] = capW; paramsU32[53] = capH; paramsU32[54] = renderW; paramsU32[55] = renderH
      paramsU32[56] = lastRenderW; paramsU32[57] = lastRenderH; paramsU32[58] = lightCount; paramsU32[59] = frameIdx
      paramsU32[60] = candidates; paramsU32[61] = maxTemporalM; paramsU32[62] = spatialNeighbors; paramsU32[63] = flags
      paramsU32[64] = clusterX; paramsU32[65] = clusterY; paramsU32[66] = clusterZ; paramsU32[67] = clusterPoolCap
      // The anchor is whole cells (a multiple of 64 on the page); doubled and wrapped to u32 as the hash's integers are.
      const editRegions = input.editRegions ?? EMPTY_EDIT_REGIONS
      const editRegionCount = Math.min(RESTIR_MAX_EDIT_REGIONS, editRegions.length)
      paramsU32[68] = (Math.round(ax) * 2) >>> 0
      paramsU32[69] = (Math.round(ay) * 2) >>> 0
      paramsU32[70] = (Math.round(az) * 2) >>> 0
      paramsU32[71] = editRegionCount >>> 0
      for (let ei = 0; ei < RESTIR_MAX_EDIT_REGIONS; ei++) {
        const off = 72 + ei * 4
        if (ei < editRegionCount) {
          const er = editRegions[ei]
          paramsF32[off] = er.centerWorld[0] - ax
          paramsF32[off + 1] = er.centerWorld[1] - ay
          paramsF32[off + 2] = er.centerWorld[2] - az
          paramsF32[off + 3] = Math.max(1.0, er.radiusCells)
        } else {
          paramsF32[off] = 0; paramsF32[off + 1] = 0; paramsF32[off + 2] = 0; paramsF32[off + 3] = 0
        }
      }

      device.queue.writeBuffer(paramsBuffer, 0, paramsRaw)

      const currIdx = ping
      const gridBuf = input.cluster?.gridBuffer ?? dummyClusterGrid
      const idxBuf = input.cluster?.indexBuffer ?? dummyClusterIndices
      const aliasBuf = input.aliasBuffer ?? dummyAlias

      const activeOut = input.scratchA ?? outputView
      const activeSpecOut = input.scratchB ?? specOutputView
      const activeTmp = input.scratchA ?? denoiseTmpView ?? activeOut
      const activeSpecTmp = input.scratchB ?? denoiseSpecTmpView ?? activeSpecOut

      const risBgs = getRisBindGroups(
        input.lightsBuffer, gridBuf, idxBuf, aliasBuf,
        input.depth, input.normal, input.albedo, input.material,
      )
      const tempBgs = getTemporalBindGroups(input.lightsBuffer, input.velocity, input.albedo, input.material)
      const spatBgs = getSpatialBindGroups(input.lightsBuffer, input.albedo, input.material, activeOut, activeSpecOut)

      const gx = (renderW + 7) >> 3
      const gy = (renderH + 7) >> 3

      // Pass 1: Initial RIS Candidate Sampling + 1 Visibility Ray + Geometry Snapshot.
      const p1 = encoder.beginComputePass(
        timing?.ris ? { label: 'restir-ris-initial', timestampWrites: timing.ris } : RIS_PASS_DESC,
      )
      p1.setPipeline(risPipe)
      p1.setBindGroup(0, risBgs[currIdx])
      if (hasOcclusionBgl && input.occlusionBindGroup) p1.setBindGroup(1, input.occlusionBindGroup)
      p1.dispatchWorkgroups(gx, gy)
      p1.end()

      // Pass 2: Temporal Reservoir Reuse (Motion Reprojection + Unbiased MIS).
      const p2 = encoder.beginComputePass(
        timing?.temporal ? { label: 'restir-temporal-reuse', timestampWrites: timing.temporal } : TEMPORAL_PASS_DESC,
      )
      p2.setPipeline(temporalPipe)
      p2.setBindGroup(0, tempBgs[currIdx])
      if (hasOcclusionBgl && input.occlusionBindGroup) p2.setBindGroup(1, input.occlusionBindGroup)
      p2.dispatchWorkgroups(gx, gy)
      p2.end()

      // Pass 3: Spatial Reservoir Reuse (Pairwise MIS + Visibility Check) + Final Linear HDR Shading.
      const runSceneDenoise = Boolean(sceneEval && !rawOutputs && denoiseTempPipe && denoiseAtrousPipe && denoiseCfgUbos && denoiseOutView)
      const p3Ts = runSceneDenoise
        ? (timing?.spatialShade?.beginningOfPassWriteIndex !== undefined
            ? { querySet: timing.spatialShade.querySet, beginningOfPassWriteIndex: timing.spatialShade.beginningOfPassWriteIndex }
            : undefined)
        : timing?.spatialShade
      const p3 = encoder.beginComputePass(
        p3Ts ? { label: 'restir-spatial-shade', timestampWrites: p3Ts } : SPATIAL_PASS_DESC,
      )
      p3.setPipeline(spatialPipe)
      p3.setBindGroup(0, spatBgs[currIdx])
      if (hasOcclusionBgl && input.occlusionBindGroup) p3.setBindGroup(1, input.occlusionBindGroup)
      p3.dispatchWorkgroups(gx, gy)
      p3.end()

      // Pass 4 (evalMode === 'scene' only): Fast temporal firefly-clamped EMA + 2-pass normal/depth
      // edge-stopping à-trous filter (steps 1, 2) eliminating 1-spp multi-light chromatic speckle
      // while preserving crisp 64-tree voxel shadows and zero wall light bleed.
      let wroteLayers = false
      if (runSceneDenoise && denoiseTempPipe && denoiseAtrousPipe && denoiseCfgUbos) {
        const dbgs = getDenoiseBindGroups(input.velocity, activeOut, activeSpecOut, activeTmp, activeSpecTmp, input.outputLayers)
        if (dbgs) {
          wroteLayers = !!input.outputLayers
          denoiseCfgI32[0] = renderW; denoiseCfgI32[1] = renderH; denoiseCfgI32[2] = 1; denoiseCfgI32[3] = 0
          device.queue.writeBuffer(denoiseCfgUbos[0], 0, denoiseCfgI32)
          denoiseCfgI32[2] = 2
          device.queue.writeBuffer(denoiseCfgUbos[1], 0, denoiseCfgI32)

          const pt = encoder.beginComputePass(DENOISE_TEMP_PASS_DESC)
          pt.setPipeline(denoiseTempPipe)
          pt.setBindGroup(0, dbgs.temp[currIdx])
          pt.dispatchWorkgroups(gx, gy)
          pt.end()

          const pa1 = encoder.beginComputePass(DENOISE_1_PASS_DESC)
          pa1.setPipeline(denoiseAtrousPipe)
          pa1.setBindGroup(0, dbgs.a1[currIdx])
          pa1.dispatchWorkgroups(gx, gy)
          pa1.end()

          const endTs = timing?.spatialShade?.endOfPassWriteIndex !== undefined
            ? { querySet: timing.spatialShade.querySet, endOfPassWriteIndex: timing.spatialShade.endOfPassWriteIndex }
            : undefined
          const pa2 = encoder.beginComputePass(
            endTs ? { label: 'restir-denoise-2', timestampWrites: endTs } : DENOISE_2_PASS_DESC,
          )
          pa2.setPipeline(denoiseAtrousPipe)
          pa2.setBindGroup(0, dbgs.a2[currIdx])
          pa2.dispatchWorkgroups(gx, gy)
          pa2.end()
        }
      }

      // Advance ping-pong & store camera state for next frame's temporal reprojection.
      ping = currIdx === 0 ? 1 : 0
      historyValid = true
      frames++
      lastRenderW = renderW
      lastRenderH = renderH
      lastLightCount = lightCount

      prevEyeX = cam.eye[0]; prevEyeY = cam.eye[1]; prevEyeZ = cam.eye[2]; prevTanHalf = cam.tanHalf
      prevFwdX = fwdX; prevFwdY = fwdY; prevFwdZ = fwdZ; prevAspect = cam.aspect
      prevRightX = rightX; prevRightY = rightY; prevRightZ = rightZ; prevNear = zNear
      prevUpX = upX; prevUpY = upY; prevUpZ = upZ; prevFar = zFar
      prevJitterX = jx; prevJitterY = jy

      if (rawOutputs) return activeOut
      return wroteLayers ? input.outputLayers!.diffuse : denoiseOutView ?? outputView
    },

    reset() {
      historyValid = false
    },

    stats() {
      return {
        reallocs,
        frames,
        resets,
        historyValid,
        capacity: [capW, capH],
        renderSize: [lastRenderW, lastRenderH],
        lightCount: lastLightCount,
        sampling: frames ? {
          initialCandidates: paramsU32[60], maxTemporalM: paramsU32[61],
          spatialNeighbors: paramsU32[62], spatialRadius: paramsF32[45],
        } : null,
        reservoirBytes: capW * capH * RESTIR_RESERVOIR_BYTES * 3,
      }
    },

    destroy() {
      if (destroyed) return
      destroyed = true
      resInitial.destroy()
      resTemporal[0].destroy()
      resTemporal[1].destroy()
      geomTex[0].destroy()
      geomTex[1].destroy()
      surfTagTex[0].destroy()
      surfTagTex[1].destroy()
      outputTex.destroy()
      specOutputTex.destroy()
      if (denoiseHistTex) { denoiseHistTex[0].destroy(); denoiseHistTex[1].destroy() }
      denoiseTmpTex?.destroy()
      denoiseOutTex?.destroy()
      if (denoiseSpecHistTex) { denoiseSpecHistTex[0].destroy(); denoiseSpecHistTex[1].destroy() }
      denoiseSpecTmpTex?.destroy()
      denoiseSpecOutTex?.destroy()
      if (denoiseCfgUbos) { denoiseCfgUbos[0].destroy(); denoiseCfgUbos[1].destroy() }
      paramsBuffer.destroy()
      dummyClusterGrid.destroy()
      dummyClusterIndices.destroy()
      dummyAlias.destroy()
      invalidateBindGroups()
    },
  }
}
