// Layer 1 Voxelwright Engine — WebGPU Rendering Public Surface (#1508).
// Re-exports place-agnostic and game-agnostic WebGPU rendering primitives from engine/
// with zero dependencies on kits/ or games/.

export {
  openGpu,
  pace,
  passTime,
  attachGpuLedger,
  offscreen,
  NEAR,
  DEPTH,
  GLOWS_OVER,
  type Gpu,
} from '../probe/gpu.ts'

export {
  RG_TRANSIENT_RGBA16F_USAGE,
  bytesPerTexel,
  createRenderGraph,
  createTransientTexturePool,
  estimateTextureBytes,
  type PooledTexture,
  type RenderGraph,
  type RenderGraphOptions,
  type RenderGraphStats,
  type RgBufferHandle,
  type RgColorAttachment,
  type RgCompiledPlan,
  type RgComputeContext,
  type RgComputePassDesc,
  type RgCustomPassDesc,
  type RgDepthAttachment,
  type RgExecutionContext,
  type RgPassBase,
  type RgPassDesc,
  type RgPassId,
  type RgPassKind,
  type RgRenderContext,
  type RgRenderPassDesc,
  type RgTextureHandle,
  type RgTransientDesc,
  type TransientPoolStats,
  type TransientTexturePool,
} from '../page/render-graph.ts'

export {
  HIZ_BUILD_WGSL,
  HIZ_MAX_HEIGHT,
  HIZ_MAX_WIDTH,
  HIZ_MIP_WGSL,
  HIZ_OCCLUSION_WGSL,
  computeHiZDims,
  createHiZPyramid,
  hizTestAabbCpu,
  type HiZDims,
  type HiZPyramid,
  type HiZSnapshot,
} from '../page/hiz-cull.ts'

export {
  HALTON_COUNT,
  MAX_HALTON_COUNT,
  TEMPORAL_DT_MAX,
  TEMPORAL_DT_MIN,
  TEMPORAL_REF_HZ,
  clampFrameDt,
} from '../page/taa-config.ts'

export {
  GOVERNOR_DEFAULTS,
  GOVERNOR_FEED_FIELDS,
  QUALITY_STEPS,
  REFRESH_SLACK,
  createGovernor,
  createGovernorFeed,
  type Governor,
  type GovernorConfig,
  type GovernorFeed,
  type GovernorFrame,
  type GovernorRange,
  type GovernorRole,
  type QualityStep,
} from '../page/res-governor.ts'

export {
  GPU_PASS_KEYS,
  classifyGpuPassLabel,
  createFrameCost,
  createGpuPassBreakdown,
  passesInOrder,
  type FrameCost,
  type FrameCostState,
  type GpuPassBreakdown,
  type GpuPassKey,
  type GpuPassMode,
} from '../page/gpu-frame-cost.ts'

export {
  FLAT,
  HEAT,
  MIRRORS,
  SHADOWS,
  type View,
} from '../page/march.ts'

export {
  DEFAULT_ATMOSPHERE,
  SKY_LUT_DIMS,
  createSkyLut,
  type AtmosphereParams,
  type SkyLut,
  type SkyLutStats,
} from '../page/sky-lut.ts'
