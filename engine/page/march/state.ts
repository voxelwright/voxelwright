// The marcher's shared state (#1603).
import type { QualityTier } from '../perf-mode.ts'
import type { CompiledShade, CompiledTiledShade } from './pipelines.ts'
import { PipelineVariants } from './variants.ts'
import type { LampTiles, LampTilesBind } from '../march-shade/lamp-tiles.ts'
import type { World } from '../world.ts'
import type { TraceCodeDeps, ReflCodeDeps } from '../march-trace.ts'
import type { EnvProbeSize, EnvProbe } from '../env-probe.ts'
import type { Span } from './span.ts'
import type { SunMaps } from '../sun.ts'
import type { ComputeSunUpdater } from '../sun-compute.ts'
import type { GtaoPass } from '../gtao.ts'
import type { WorldVoxelizer } from '../gi-world.ts'
import type { RenderGraph } from '../render-graph.ts'
import type { TargetAux, Marcher, View, SkylineRadianceFeed, WaterCausticsOptions, Air, Beacon, NeonLight, Moon, ShadeClassCompileRecord } from './types.ts'
import type { createRoadRunoff } from '../road-runoff.ts'
import type { LocalLights } from '../lights.ts'
import type { TubeLights } from '../tube-lights.ts'
import type { WorkbenchKnobsGpu } from '../workbench-knobs.ts'
import type { DynamicShadows } from '../dynamic-shadows.ts'
import type { CatenaryWires } from '../catenary-wires.ts'
import type { SkyLut } from '../sky-lut.ts'
import type { VolumetricClouds } from '../volumetric-clouds.ts'
import type { GroundTrails } from '../ground-trails.ts'
import type { BrickSurfacePass } from '../brick-surface.ts'
import type { WindFieldPass } from '../wind-field.ts'
import type { VoxelGIPass } from '../gi.ts'
import type { Phase6GiController } from '../phase6-gi.ts'
import type { RestirDIPass } from '../restir.ts'
import type { GlowPass } from '../glow.ts'
import type { TaaPass } from '../taa.ts'
import type { FroxelFogPass, FroxelOrographicParams } from '../froxel-fog.ts'
import type { Rewind } from '../rewind.ts'
import type { VoxelBvh } from '../voxel-bvh.ts'
import type { DynamicSbvRenderer } from '../dynamic-sbv.ts'
import type { DecalSystem } from '../decals.ts'
import type { SdfSculpt } from '../sdf-sculpt.ts'
import type { PhotoModePass } from '../photo.ts'
import type { LookThemeId, DofSettings } from '../looks.ts'
import type { WaterCausticsFeed } from '../water.ts'
import type { Target } from '../../probe/gpu.ts'

/**
 * What the marcher keeps between frames, shared by march.ts and the modules in march/ (#1603). A class with
 * every field declared, so V8 gives each instance one fixed shape and reads stay as cheap as the closure's
 * variables were. Fields come from `marcher()`'s locals: a value used by one module only stays local there.
 */
export class MarchState {
  device!: GPUDevice
  format!: GPUTextureFormat
  world!: World
  behind!: boolean
  deferMirrors!: boolean
  envProbeFacesPerFrame!: number | undefined
  grid!: readonly [number, number, number]
  hasCompute!: boolean
  canF16!: boolean
  WATER_CAUSTICS_WGSL!: "\nstruct WaterCausticsUniforms {\n  // x: anchor-relative Bay seaLevel (cells), y: time (s), z: submergedReach (cells), w: wallReach (cells)\n  waterTime: vec4f,\n  // xyz: unit sun/moon direction, w: patternScale (cycles per world cell)\n  sunDirScale: vec4f,\n  // rgb: linear HDR caustic light color, w: intensity\n  sunColorGain: vec4f,\n  // x: wallBounceGain, y: chromaticDispersion, z: waveSpeed, w: overcastDamp (0..1)\n  wallAndDisp: vec4f,\n  // xy: f64-wrapped anchor phase for Layer 0 (mod 256), zw: f64-wrapped anchor phase for rotated Layer 1 (mod 256)\n  phaseA: vec4f,\n  // Optional active flowing-water pool anchor-relative XZ bounds (minX, minZ, maxX, maxZ)\n  poolBounds: vec4f,\n  // x: anchor-relative poolWaterY (cells), y: poolActive (0/1), z: maxDist (cells), w: enabled (0/1)\n  poolInfo: vec4f,\n}\n\nfn causticHash22(cell: vec2i) -> vec2f {\n  let w = vec2u(cell & vec2i(255));\n  var h1 = (w.x * 73856093u) ^ (w.y * 83492791u) ^ 0x9e3779b9u;\n  h1 = (h1 ^ (h1 >> 15u)) * 0x2c1b3c6du;\n  h1 = h1 ^ (h1 >> 13u);\n  var h2 = (w.x * 19349663u) ^ (w.y * 2654435761u) ^ 0x85ebca6bu;\n  h2 = (h2 ^ (h2 >> 15u)) * 0x297a2d39u;\n  h2 = h2 ^ (h2 >> 13u);\n  return vec2f(f32(h1 >> 8u), f32(h2 >> 8u)) * (1.0 / 16777216.0);\n}\n\n// Single animated Voronoi-ridge cusp network on a wrapped 256x256 integer lattice.\nfn causticVoronoiRidge(p: vec2f, t: f32, sharpness: f32) -> f32 {\n  let base = vec2i(floor(p));\n  let frac = fract(p);\n  var d1 = 8.0;\n  var d2 = 8.0;\n  for (var oy = -1; oy <= 1; oy++) {\n    for (var ox = -1; ox <= 1; ox++) {\n      let nOff = vec2i(ox, oy);\n      let h = causticHash22(base + nOff);\n      let phase = h * 6.2831853;\n      let pt = vec2f(f32(ox), f32(oy)) + vec2f(0.5) + vec2f(\n        sin(t * 1.28 + phase.x) * 0.36,\n        cos(t * 1.12 + phase.y) * 0.36,\n      );\n      let delta = pt - frac;\n      let dist = length(delta);\n      if (dist < d1) {\n        d2 = d1;\n        d1 = dist;\n      } else if (dist < d2) {\n        d2 = dist;\n      }\n    }\n  }\n  let ridge = max(d2 - d1, 0.0);\n  return exp(-ridge * sharpness);\n}\n\n// Dual-layer counter-drifting optical wave-caustic web (constructive intersections produce bright caustic cusps).\nfn waterCausticWeb(uv0: vec2f, uv1: vec2f, time: f32, sharpness: f32) -> f32 {\n  let drift0 = vec2f(time * 0.24, time * 0.16);\n  let drift1 = vec2f(-time * 0.19, time * 0.27);\n  let c0 = causticVoronoiRidge(uv0 + drift0, time, sharpness);\n  let c1 = causticVoronoiRidge(uv1 + drift1, time * 1.17 + 1.9, sharpness * 0.92);\n  let cusp = c0 * c1 * 0.90 + min(c0, c1) * 0.45 + (c0 + c1) * 0.22;\n  return clamp(cusp, 0.0, 2.5);\n}\n\n// Evaluates linear HDR water caustic irradiance (multiply by surface albedo) relative to a single water plane.\n// Handles both submerged refraction caustics (dy < 0) and adjacent stone/pier wall reflection shimmer (dy >= 0).\nfn evalWaterCausticsAtLevel(\n  worldPosRel: vec3f,\n  normal: vec3f,\n  waterYRel: f32,\n  sunVis: f32,\n  viewDist: f32,\n  pixelWidthCells: f32,\n) -> vec3f {\n  var outIrr = vec3f(0.0);\n  let enabled = waterCaustics.poolInfo.w;\n  let overcastDamp = waterCaustics.wallAndDisp.w;\n  let maxDist = max(waterCaustics.poolInfo.z, 100.0);\n  let subReach = max(waterCaustics.waterTime.z, 1.0);\n  let wallReach = max(waterCaustics.waterTime.w, 1.0);\n  let dy = worldPosRel.y - waterYRel;\n\n  if (enabled > 0.5 && sunVis > 0.01 && overcastDamp > 0.01 && viewDist < maxDist && dy > -subReach && dy < wallReach) {\n    let scale0 = max(waterCaustics.sunDirScale.w, 1e-4);\n    let scale1 = scale0 * 1.38;\n    // Nyquist footprint anti-aliasing so distant piers/seabeds never sparkle into sub-pixel noise.\n    let nyquist = 1.0 - smoothstep(0.18, 0.62, max(pixelWidthCells, 0.0) * scale0);\n    let distFade = 1.0 - smoothstep(maxDist * 0.52, maxDist, viewDist);\n    let baseFade = nyquist * distFade * sunVis * overcastDamp;\n\n    if (baseFade > 0.002) {\n      let sunDir = waterCaustics.sunDirScale.xyz;\n      let tAnim = waterCaustics.waterTime.y * waterCaustics.wallAndDisp.z;\n      let n = normalize(normal);\n\n      if (dy < 0.0) {\n        // Submerged seabed, stone seawall base, or pier pilings: Snell-refracted sunlight projection.\n        let subDepth = -dy;\n        let refrSun = normalize(vec3f(sunDir.x * 0.75, max(sunDir.y, 0.24), sunDir.z * 0.75));\n        let projXZ = worldPosRel.xz + refrSun.xz * (subDepth / max(refrSun.y, 0.24));\n        let rotXZ = vec2f(projXZ.x * 0.8 - projXZ.y * 0.6, projXZ.x * 0.6 + projXZ.y * 0.8);\n        let uv0 = projXZ * scale0 + waterCaustics.phaseA.xy;\n        let uv1 = rotXZ * scale1 + waterCaustics.phaseA.zw;\n\n        let shallowRamp = smoothstep(0.0, 2.2, subDepth);\n        let depthFade = exp(-subDepth * (2.6 / subReach)) * (1.0 - smoothstep(subReach * 0.75, subReach, subDepth));\n        let facing = clamp(dot(n, refrSun) * 0.85 + 0.15, 0.0, 1.0);\n        // Tighter optical focusing in shallow water (0.5-3.0 m) transitioning to softer caustic pools deeper down.\n        let depthT = clamp(subDepth / subReach, 0.0, 1.0);\n        let sharp = mix(8.2, 4.2, depthT);\n        let focusBoost = mix(1.22, 0.88, smoothstep(0.0, 0.42, depthT));\n\n        let disp = waterCaustics.wallAndDisp.y * clamp(subDepth * 0.016, 0.0, 0.36) * nyquist;\n        var patRgb = vec3f(0.0);\n        if (disp > 0.015) {\n          let shift = normalize(vec2f(refrSun.x, refrSun.z) + vec2f(0.001, 0.0)) * disp;\n          let rWeb = waterCausticWeb(uv0 + shift, uv1 + shift * 1.2, tAnim, sharp);\n          let gWeb = waterCausticWeb(uv0, uv1, tAnim, sharp);\n          let bWeb = waterCausticWeb(uv0 - shift, uv1 - shift * 1.2, tAnim, sharp);\n          patRgb = vec3f(rWeb, gWeb, bWeb);\n        } else {\n          patRgb = vec3f(waterCausticWeb(uv0, uv1, tAnim, sharp));\n        }\n\n        let waterTint = mix(vec3f(0.88, 0.99, 1.04), vec3f(0.38, 0.85, 0.97), clamp(subDepth / (subReach * 0.65), 0.0, 1.0));\n        let weight = shallowRamp * depthFade * facing * focusBoost * waterCaustics.sunColorGain.w * baseFade;\n        outIrr = waterCaustics.sunColorGain.rgb * waterTint * patRgb * weight;\n      } else {\n        // Adjacent vertical stone seawalls, pier pilings, and pier undersides: reflected wave shimmer.\n        let wallFacing = 1.0 - smoothstep(0.32, 0.85, n.y);\n        let wallGain = waterCaustics.wallAndDisp.x;\n        if (wallFacing > 0.01 && wallGain > 0.001) {\n          let riseRamp = smoothstep(0.0, 1.6, dy);\n          let heightFade = 1.0 - smoothstep(wallReach * 0.15, wallReach, dy);\n          let projXZ = worldPosRel.xz - sunDir.xz * (dy / max(sunDir.y, 0.28)) + vec2f(dy * 0.22, -dy * 0.18);\n          let rotXZ = vec2f(projXZ.x * 0.8 - projXZ.y * 0.6, projXZ.x * 0.6 + projXZ.y * 0.8);\n          let uv0 = projXZ * scale0 + waterCaustics.phaseA.xy;\n          let uv1 = rotXZ * scale1 + waterCaustics.phaseA.zw;\n          let web = waterCausticWeb(uv0, uv1, tAnim * 1.15, 5.2);\n          let bayTint = vec3f(0.76, 0.94, 1.02);\n          let weight = riseRamp * heightFade * wallFacing * wallGain * waterCaustics.sunColorGain.w * baseFade;\n          outIrr = waterCaustics.sunColorGain.rgb * bayTint * (web * weight);\n        }\n      }\n    }\n  }\n  return max(outIrr, vec3f(0.0));\n}\n\n// Primary entry point evaluating Bay/sea caustics plus any active elevated flowing-water pool.\nfn evalWaterCaustics(\n  worldPosRel: vec3f,\n  normal: vec3f,\n  sunVis: f32,\n  viewDist: f32,\n  pixelWidthCells: f32,\n) -> vec3f {\n  var irr = evalWaterCausticsAtLevel(\n    worldPosRel,\n    normal,\n    waterCaustics.waterTime.x,\n    sunVis,\n    viewDist,\n    pixelWidthCells,\n  );\n  if (waterCaustics.poolInfo.y > 0.5) {\n    let pad = max(waterCaustics.waterTime.w, 12.0);\n    if (\n      worldPosRel.x >= waterCaustics.poolBounds.x - pad &&\n      worldPosRel.x <= waterCaustics.poolBounds.z + pad &&\n      worldPosRel.z >= waterCaustics.poolBounds.y - pad &&\n      worldPosRel.z <= waterCaustics.poolBounds.w + pad\n    ) {\n      let poolIrr = evalWaterCausticsAtLevel(\n        worldPosRel,\n        normal,\n        waterCaustics.poolInfo.x,\n        sunVis,\n        viewDist,\n        pixelWidthCells,\n      );\n      irr = max(irr, poolIrr);\n    }\n  }\n  return irr;\n}\n"
  waterCausticsBinding!: (group?: number, binding?: number) => string
  WATER_CAUSTICS_BYTES!: 112
  detailedRain!: boolean
  gtaoWanted!: boolean
  giOn!: boolean
  fastShadeOn!: boolean
  autotileOn!: boolean
  taaMetaOn!: boolean
  sparseVisInit!: boolean
  splitReflOn!: boolean
  csSurfaceHalfGbuf!: boolean
  tileListsOn!: boolean
  brickSurfaceEnabled!: boolean
  groundTrailsEnabled!: boolean
  foliageShadeEnabled!: boolean
  foliageWarpEnabled!: boolean
  upperWindowEnabled!: boolean
  layeredAsphaltEnabled!: boolean
  farWallsEnabled!: boolean
  /** Whether any far wall, and any freeway, is told round the eye now: with neither their passes are left out. */
  farWallsTold = false
  bridgesTold = false
  traceDeps!: TraceCodeDeps
  reflDeps!: ReflCodeDeps
  deferNonCritical!: boolean
  bootMirrorsRequested!: boolean
  bootMirrorsOnly!: boolean
  mirrorsEnabled!: boolean
  clusterExpected!: boolean
  restirExpected!: boolean
  podiumBoot!: boolean
  eagerGtao!: boolean
  eagerGi!: boolean
  eagerRestir!: boolean
  eagerNight!: boolean
  inlineRefl!: boolean
  oneForm!: boolean
  requestedEnvProbeSize!: EnvProbeSize | undefined
  sunMaps!: SunMaps
  maps!: boolean
  /** The sun follows the real sky, and empties the sun maps every minute. */
  liveSun = false
  /** Whether the light goes on by itself (a shared city's day): the sun's maps follow it, a new set drawn beside the old. */
  sunFollows = false
  /** Where the light of the maps in use and of those being drawn is told, to be put in `globals` for the one and back for the other. */
  sunSwap: GPUBuffer | null = null
  sunBeat = 0
  globals!: GPUBuffer
  looks!: GPUBuffer
  F!: number
  beamLayout0!: GPUBindGroupLayout
  beamLayout1!: GPUBindGroupLayout
  beamLayout!: GPUPipelineLayout
  visLayout0!: GPUBindGroupLayout
  visLayout1!: GPUBindGroupLayout
  visLayout!: GPUPipelineLayout
  visFlatLayout1!: GPUBindGroupLayout
  visFlatLayout!: GPUPipelineLayout
  visEdgeLayout1!: GPUBindGroupLayout
  visCoarseLayout1!: GPUBindGroupLayout
  visCoarseLayout!: GPUPipelineLayout
  visWallsLayout1!: GPUBindGroupLayout
  visWallsLayout!: GPUPipelineLayout
  visNearLayout1!: GPUBindGroupLayout
  visNearLayout!: GPUPipelineLayout
  visEdgeLayout!: GPUPipelineLayout
  halfGbufLayout0!: GPUBindGroupLayout
  halfGbufLayout1!: GPUBindGroupLayout
  halfGbufLayout!: GPUPipelineLayout
  shadeLayout0!: GPUBindGroupLayout
  shadeLayout1!: GPUBindGroupLayout
  reflWorldLayout0!: GPUBindGroupLayout
  reflClassifyLayout1!: GPUBindGroupLayout
  reflTraceLayout1!: GPUBindGroupLayout
  reflDenoiseLayout1!: GPUBindGroupLayout
  reflSkyLayout2!: GPUBindGroupLayout
  reflClassifyLayout!: GPUPipelineLayout
  reflTraceLayout!: GPUPipelineLayout
  reflDenoiseLayout!: GPUPipelineLayout
  envProbeLayout1!: GPUBindGroupLayout
  envProbeLayout!: GPUPipelineLayout
  shadeLayout2!: GPUBindGroupLayout
  canGroundTrails!: true
  shadeLayout3!: GPUBindGroupLayout
  shadeLayout!: GPUPipelineLayout
  sunLayout0!: GPUBindGroupLayout
  sunLayout1!: GPUBindGroupLayout
  sunLayout!: GPUPipelineLayout
  visExtraConstants!: Record<string, number>
  shadeExtraConstants!: Record<string, number>
  reflExtraConstants!: Record<string, number>
  gtaoMax!: [number, number]
  bootMirrors!: boolean
  initSunUpdater!: ComputeSunUpdater | null
  initGtao!: GtaoPass | null
  initVoxelizer!: WorldVoxelizer | null
  initMirrors!: CompiledShade | null
  initPlain!: CompiledShade | null
  reshadeGen!: number
  secondaryWarmStarted!: boolean
  diveWarmFormat?: GPUTextureFormat
  shadeModNow!: GPUShaderModule
  visModNow!: GPUShaderModule | null
  reflModNow!: GPUShaderModule | null
  beamPipeline!: GPUComputePipeline | null
  visPodiumPipeline!: GPUComputePipeline | null
  sunPipeline!: GPURenderPipeline | null
  halfGbufPipeline!: GPURenderPipeline | null
  reflClassifyPipe!: GPUComputePipeline | null
  tileSpansPipe!: GPUComputePipeline | null
  reflTraceDayPipe!: GPUComputePipeline | null
  reflTraceNightPipe!: GPUComputePipeline | null
  reflDenoisePipe!: GPUComputePipeline | null
  envProbeDayPipe!: GPUComputePipeline | null
  envProbeNightPipe!: GPUComputePipeline | null
  envProbe!: EnvProbe | null
  pendingEnvProbe!: EnvProbe | null
  envProbeResize!: number
  envProbeBind1!: GPUBindGroup | null
  lastDrawAnchor!: [number, number, number]
  beamLoading!: Promise<void> | null
  visPodiumLoading!: Promise<void> | null
  sunRenderLoading!: Promise<void> | null
  sunUpdaterLoading!: Promise<void> | null
  halfGbufLoading!: Promise<void> | null
  surfaceLoading!: Promise<void> | null
  reflModLoading!: Promise<GPUShaderModule | null> | null
  reflLoading!: Promise<void> | null
  reflNightLoading!: Promise<void> | null
  sunUpdater!: ComputeSunUpdater | null
  marchDestroyed!: boolean
  gtaoPass!: GtaoPass | null
  gtaoGrowing!: Promise<void> | null
  gtaoGen!: number
  gtaoFailed!: boolean
  voxelizer!: WorldVoxelizer | null
  voxelizerLoading!: Promise<void> | null
  voxelizerFailed!: boolean
  lastGtaoRan!: boolean
  requestedShadeKey = ''
  lastGiRan!: boolean
  lastGiCarried!: boolean
  lastLegacyGiRan!: boolean
  lastRestirRan!: boolean
  qualityTier!: QualityTier
  isPhone!: boolean
  restirLodQuery!: boolean | null
  restirLodEnabled!: boolean
  lastReflRan!: boolean
  gtaoFallbackTex!: GPUTexture
  gtaoFallbackView!: GPUTextureView
  reflFallbackTex!: GPUTexture
  reflFallbackView!: GPUTextureView
  zeroHalfTex!: GPUTexture
  zeroHalfView!: GPUTextureView
  zeroHalfArrayTex!: GPUTexture
  zeroHalfArrayView!: GPUTextureView
  restirPackedTex!: GPUTexture | null
  restirPackedView!: GPUTextureView | null
  restirPackedW!: number
  restirPackedH!: number
  sparseVisOn!: boolean
  readonly visPipelines = new PipelineVariants<GPUComputePipeline>()
  /** Coarse, flat and edge stage, and the edge stage with the whole walk in it, for the rays the others leave (the edge stage itself where they leave none). */
  readonly sparsePipelines = new PipelineVariants<readonly [GPUComputePipeline, GPUComputePipeline, GPUComputePipeline, GPUComputePipeline]>()
  readonly shadePipelines = new PipelineVariants<CompiledShade>()
  readonly shadeClassPipelines = new PipelineVariants<CompiledTiledShade>()
  shadeClassCompileByVariant!: Map<string, ShadeClassCompileRecord>
  lastClassCompileKey = ''
  drawnShadePipelines!: WeakSet<GPURenderPipeline>
  coldShadeDraws!: number
  coldShadePending!: boolean
  coldShadeToken!: number
  lastDrawnShade: CompiledShade | null = null
  lastShadeTiled = false
  /** Tells the tiles a lamp reaches from the rest, for a day that would otherwise be all night set (march-shade/lamp-tiles.ts). */
  lampTiles: LampTiles | null = null
  lampTilesAsked = false
  lampTilesBind: LampTilesBind | null = null
  /** Whether the last tiled shade pass shared its tiles between the day and the night set. */
  lastLampSplit = false
  probeShadeMod!: GPUShaderModule | null
  probeShadeLayout1!: GPUBindGroupLayout | null
  probeShadeLayout3!: GPUBindGroupLayout | null
  probeShadeLayout!: GPUPipelineLayout | null
  probeShadePipelines!: Map<string, GPURenderPipeline>
  get warmMirrors() {
    return this.mirrorsEnabled && (!!this.initMirrors || (this.secondaryWarmStarted && !this.deferMirrors))
  }
  traceParams!: GPUBuffer
  shadeExtra!: GPUBuffer
  traceParamsRaw!: ArrayBuffer
  traceParamsU32!: Uint32Array<ArrayBuffer>
  traceParamsF32!: Float32Array<ArrayBuffer>
  shadeExtraRaw!: ArrayBuffer
  shadeExtraBuf!: Float32Array<ArrayBuffer>
  shadeExtraU32!: Uint32Array<ArrayBuffer>
  visAllocW!: number
  visAllocH!: number
  coarseAllocW!: number
  coarseAllocH!: number
  halfAllocW!: number
  halfAllocH!: number
  beamTex!: GPUTexture | null
  beamView!: GPUTextureView
  vis0Tex!: GPUTexture | null
  vis0View!: GPUTextureView
  vis1Tex!: GPUTexture | null
  vis1View!: GPUTextureView
  vis0CoarseTex!: GPUTexture | null
  vis0CoarseView!: GPUTextureView | null
  vis1CoarseTex!: GPUTexture | null
  vis1CoarseView!: GPUTextureView | null
  /** The render pass's `depth32float` depth and the compute pass's `r32float` one: each made when its maker first runs. */
  halfDepthTex!: GPUTexture | null
  halfDepthRasterView!: GPUTextureView | null
  halfDepthFloatTex!: GPUTexture | null
  halfDepthFloatView!: GPUTextureView | null
  /** Whichever of the two this frame's half G-buffer was written to: what GI and ReSTIR read. */
  halfDepthView!: GPUTextureView
  /** What wrote the last frame's half G-buffer; null when nothing asked for one. */
  halfGbufBy!: 'surface' | 'raster' | null
  halfGeomView!: GPUTextureView | null
  halfVelTex!: GPUTexture | null
  halfVelView!: GPUTextureView
  halfMatTex!: GPUTexture | null
  halfMatView!: GPUTextureView
  halfAlbedoTex!: GPUTexture | null
  halfAlbedoView!: GPUTextureView
  halfMatAlbedoView!: GPUTextureView | null
  marchGraph!: RenderGraph
  beamBind1!: GPUBindGroup | null
  visBind1!: GPUBindGroup | null
  visCoarseBind1!: GPUBindGroup | null
  visFlatBind1!: GPUBindGroup | null
  visEdgeBind1!: GPUBindGroup | null
  /** The whole walk's, for rays the edge stage left (they look through a pane, or go on past the end of a far wall). */
  visPanesBind1!: GPUBindGroup | null
  visAgainBind1!: GPUBindGroup | null
  /** The far walls' own pass, onto the coarse stage's textures and the full ones. */
  visWallsBind1!: readonly [GPUBindGroup, GPUBindGroup] | null
  /** Near L0 surface refinement pass (`cs_vis_near`), onto the coarse stage's textures and the full ones (#2855). */
  visNearBind1!: readonly [GPUBindGroup, GPUBindGroup] | null
  /** What the walking stages leave for later passes (`march-trace/vis.ts` LaterRW), and the rays that go on past a far wall. */
  laterBuf!: GPUBuffer | null
  againBuf!: GPUBuffer | null
  laterCapPixels!: number
  /** What such a list begins a pass as, by how often its rays may still go on, and one for a pass that leaves nothing. */
  laterResetBuf!: GPUBuffer | null
  laterNoneBuf!: GPUBuffer | null
  /** Compacted near L0 refinement list (`march-trace/vis.ts` NearRW), reset rows (full/coarse), and 1-entry stand-in (#2855). */
  nearBuf!: GPUBuffer | null
  nearCapPixels!: number
  nearResetBuf!: GPUBuffer | null
  /** The coarse and edge stages leave a pane that is looked through to a pass that has the whole walk in it. */
  panesLaterEnabled!: boolean
  /** Desktop coarse/edge stages defer near L0 surface refinement to `cs_vis_near` (#2855). */
  nearLaterEnabled!: boolean
  visWallsPipeline: GPUComputePipeline | null = null
  visWallsOf: GPUShaderModule | null = null
  visWallsMade: Promise<GPUComputePipeline | null> = Promise.resolve(null)
  visNearPipeline: GPUComputePipeline | null = null
  visNearOf: GPUShaderModule | null = null
  visNearMade: Promise<GPUComputePipeline | null> = Promise.resolve(null)
  edgeArgsResetBuf!: GPUBuffer | null
  edgeArgsBuf!: GPUBuffer | null
  edgeArgsReadBuf!: GPUBuffer | null
  edgeListBuf!: GPUBuffer | null
  edgeListCapPixels!: number
  halfGbufBind1!: GPUBindGroup | null
  shadeBind1!: GPUBindGroup | null
  shadeBind1Refl!: [GPUBindGroup, GPUBindGroup] | null
  boundGtaoView!: GPUTextureView
  boundGiView!: GPUTextureView
  boundRestirView!: GPUTextureView
  reflParamsRaw!: ArrayBuffer
  reflParamsU32!: Uint32Array<ArrayBuffer>
  reflParamsF32!: Float32Array<ArrayBuffer>
  reflParamsBuf!: GPUBuffer | null
  reflArgsResetBuf!: GPUBuffer | null
  reflArgsBuf!: GPUBuffer | null
  reflArgsReadBuf!: GPUBuffer | null
  reflListBuf!: GPUBuffer | null
  reflListCap!: number
  /** Bound as the worklist when only the half G-buffer is asked for, so reflections off allocate no list. */
  reflNoListBuf!: GPUBuffer | null
  tileArgsResetBuf!: GPUBuffer | null
  tileArgsBuf!: GPUBuffer | null
  tileArgsReadBuf!: GPUBuffer | null
  tileListsBuf!: GPUBuffer | null
  tileGridBuf!: GPUBuffer | null
  tileGridReadBuf!: GPUBuffer | null
  /** Bound as the shade tile list when tile-list emission is off, so off allocates no screen-sized tile list. */
  tileNoListBuf!: GPUBuffer | null
  /** 4-byte dummy storage buffer bound at `@group(0) @binding(11)` (`shadeTileLists`) whenever `tileListsBuf` is inactive. */
  tileListsDummyBuf!: GPUBuffer
  tileMaxTiles!: number
  tileGrid!: [number, number]
  lastTileListsRan!: boolean
  reflAllocW!: number
  reflAllocH!: number
  reflReallocs!: number
  reflDispatches!: number
  reflRawView!: GPUTextureView | null
  reflBoundRawView!: GPUTextureView | null
  reflHalfGeomFallbackTex!: GPUTexture | null
  reflHalfGeomFallbackView!: GPUTextureView | null
  reflHalfVelFallbackTex!: GPUTexture | null
  reflHalfVelFallbackView!: GPUTextureView | null
  reflHalfMatFallbackTex!: GPUTexture | null
  reflHalfMatFallbackView!: GPUTextureView | null
  reflHalfDepthFallbackTex!: GPUTexture | null
  reflHalfDepthFallbackView!: GPUTextureView | null
  reflBoundHalfDepthView!: GPUTextureView | null
  reflBoundHalfGeomView!: GPUTextureView | null
  reflBoundHalfVelView!: GPUTextureView | null
  reflBoundHalfMatView!: GPUTextureView | null
  reflHistTex!: [GPUTexture, GPUTexture] | null
  reflHistView!: [GPUTextureView, GPUTextureView] | null
  reflMetaTex!: [GPUTexture, GPUTexture] | null
  reflMetaView!: [GPUTextureView, GPUTextureView] | null
  reflWorldBind0!: GPUBindGroup | null
  reflSkyBind2!: GPUBindGroup | null
  reflClassifyBind1!: GPUBindGroup | null
  reflTraceBind1!: GPUBindGroup | null
  reflDenoiseBind1!: [GPUBindGroup, GPUBindGroup] | null
  reflPing!: number
  prevReflW!: number
  prevReflH!: number
  prevFullW!: number
  prevFullH!: number
  reflNeedsReset!: boolean
  reflAutoFrame!: number
  lastReflTiles!: number
  neonLayout!: GPUBindGroupLayout
  neonPipelineLayout!: GPUPipelineLayout
  neonModPromise!: Promise<GPUShaderModule> | null
  neonPipelines!: Map<GPUTextureFormat, GPURenderPipeline>
  neonMaking!: Set<GPUTextureFormat>
  neonBind!: GPUBindGroup | null
  sdfClayLayout!: GPUBindGroupLayout
  sdfClayPipelineLayout!: GPUPipelineLayout
  sdfClayModPromise!: Promise<GPUShaderModule> | null
  sdfClayPipelines!: Map<GPUTextureFormat, GPURenderPipeline>
  sdfClayMaking!: Set<GPUTextureFormat>
  sdfClayBind!: GPUBindGroup | null
  sdfClayBoundBuf!: GPUBuffer | null
  auxCache!: { get(size: readonly [number, number]): TargetAux; setActive(item: TargetAux | null): void; pin(item: TargetAux): void; unpin(item: TargetAux): void; evict(item: TargetAux): boolean; readonly size: number; has(size: readonly [number, number]): boolean; destroyAll(immediate?: ((item: TargetAux) => void) | undefined): void; }
  lastAux!: TargetAux
  glassReady!: boolean
  panesWritten!: WeakSet<GPUTexture>
  screenTexture!: GPUTexture
  screen!: { texture: GPUTexture; view: GPUTextureView; up: number; moon: number; sky: boolean; portal: boolean; rect: [number, number, number, number]; }
  roadBuffer!: GPUBuffer
  fallbackWaterMap!: GPUBuffer
  runoff!: Awaited<ReturnType<typeof createRoadRunoff>> | null
  runoffLoading!: Promise<void> | null
  runoffFailed!: boolean
  pendingRunoffParked!: Parameters<Marcher['roadWeather']>[0]
  marksBuffer!: GPUBuffer
  localLights!: LocalLights
  tubeLights!: TubeLights
  knobs!: WorkbenchKnobsGpu
  clusterFallbackParams!: GPUBuffer
  clusterFallbackLights!: GPUBuffer
  clusterFallbackGrid!: GPUBuffer
  clusterFallbackIndices!: GPUBuffer
  clusterFallbackGobos!: GPUBuffer
  clusterFallbackGoboTex!: GPUTexture
  clusterFallbackBind!: GPUBindGroup
  dynShadowFallbackUniform!: GPUBuffer
  dynShadowFallbackTex!: GPUTexture
  dynShadowFallbackView!: GPUTextureView
  dynShadowFallbackCmp!: GPUSampler
  skyViewFallbackTex!: GPUTexture
  skyViewFallbackView!: GPUTextureView
  skyAerialFallbackTex!: GPUTexture
  skyAerialFallbackView!: GPUTextureView
  skyFallbackLinear!: GPUSampler
  skyShFallbackBuf!: GPUBuffer
  waterCausticsFallbackBuf!: GPUBuffer
  wireShadowFallbackUniform!: GPUBuffer
  wireShadowFallbackTex!: GPUTexture
  wireShadowFallbackView!: GPUTextureView
  wireShadowFallbackSamp!: GPUSampler
  volCloudsFallbackTex!: GPUTexture
  volCloudsFallbackView!: GPUTextureView
  brickSurfaceFallbackBuf!: GPUBuffer
  groundTrailFallbackTex!: GPUTexture
  groundTrailFallbackView!: GPUTextureView
  groundTrailFallbackSamp!: GPUSampler
  windFallbackUniform!: GPUBuffer
  windFallbackTex!: GPUTexture
  windFallbackView!: GPUTextureView
  treeVeilFallbackTex!: GPUTexture
  treeVeilFallbackView!: GPUTextureView
  /** What the visibility passes read veiled columns from (tree-veil.ts). */
  treeVeilView!: GPUTextureView
  windFallbackSamp!: GPUSampler
  extDynShadows!: DynamicShadows | null
  dynShadowSourceFor!: DynamicShadows | null | undefined
  dynShadowSource!: { uniform: GPUBuffer; view: GPUTextureView; sampler: GPUSampler } | null
  extCatenaryWires!: CatenaryWires | null
  extSkyLut!: SkyLut | null
  extVolClouds!: VolumetricClouds | null
  extGroundTrails!: GroundTrails | null
  lastGroundTrailView!: GPUTextureView | null
  extBrickSurface!: BrickSurfacePass | null
  lastBrickSurfaceBuf!: GPUBuffer | null
  extWindField!: WindFieldPass | null
  visBind0Cache!: WeakMap<GPUTextureView, GPUBindGroup>
  extGi!: VoxelGIPass | null
  extPhase6Gi!: Phase6GiController | null
  extRestir!: RestirDIPass | null
  pendingEditRegions: { readonly centerWorld: readonly [number, number, number]; readonly radiusCells: number; age?: number }[] = []
  extGlow!: GlowPass | null
  extTaa!: TaaPass | null
  extFroxelFog!: FroxelFogPass | null
  extRewind!: Rewind | null
  extVoxelBvh!: VoxelBvh | null
  extDynamicSbv!: DynamicSbvRenderer | null
  ownedDynamicSbv!: DynamicSbvRenderer | null
  extDecals!: DecalSystem | null
  ownedDecals!: DecalSystem | null
  extSdfSculpt!: SdfSculpt | null
  photoPass!: PhotoModePass | null
  photoScratchTex!: GPUTexture | null
  photoScratchDepth!: GPUTexture | null
  photoScratchW!: number
  photoScratchH!: number
  lookTheme!: LookThemeId
  motionBlurStrength!: number
  dofSettings!: DofSettings | null
  reducedMotion!: boolean
  lastCameraCut!: boolean
  lastView!: View | null
  lastAnchor!: [number, number, number]
  lastRenderW!: number
  lastRenderH!: number
  lastAllocW!: number
  lastAllocH!: number
  lastColorView!: GPUTextureView | null
  lastDepthView!: GPUTextureView | null
  lastTime!: number
  hoverWords!: Uint32Array<ArrayBuffer>
  orographicFog!: FroxelOrographicParams | null
  skylineFeed!: SkylineRadianceFeed | null
  waterCausticsEnabled!: boolean
  waterCausticsFeed!: WaterCausticsFeed | null
  waterCausticsOpts!: WaterCausticsOptions
  causticsSunColor!: [number, number, number]
  giSunIrrBuf!: [number, number, number]
  giSkyZenithBuf!: [number, number, number]
  giSkyHorizonBuf!: [number, number, number]
  giSkyGroundBuf!: [number, number, number]
  giSkyObj!: { zenith: [number, number, number]; horizon: [number, number, number]; ground: [number, number, number]; sunGlow: number }
  restirJitterBuf!: [number, number]
  shadeBind3Cache!: WeakMap<GPUTextureView, GPUBindGroup>
  cachedClusterBg!: GPUBindGroup | null
  cachedClusterRef!: GPUBuffer | null
  beamBind0!: GPUBindGroup
  visBind0!: GPUBindGroup
  shadeBind0!: GPUBindGroup
  sunBind0!: GPUBindGroup
  halfGbufBind0!: GPUBindGroup
  sunTiles!: { buffer: GPUBuffer; bind: GPUBindGroup; }[]
  block!: ArrayBuffer
  f!: Float32Array<ArrayBuffer>
  u!: Uint32Array<ArrayBuffer>
  i32!: Int32Array<ArrayBuffer>
  farMap!: number[]
  farWedge!: readonly number[] | null
  farKeep!: readonly number[] | null
  farEdits!: readonly (readonly number[])[]
  lit!: Float32Array | null
  farBuf!: Float32Array<ArrayBuffer>
  wedgeBuf!: Float32Array<ArrayBuffer>
  keepBuf!: Float32Array<ArrayBuffer>
  editsBuf!: Float32Array<ArrayBuffer>
  litBuf!: Float32Array<ArrayBuffer>
  hasPrevView!: boolean
  prevEye!: [number, number, number]
  prevFwd!: [number, number, number]
  prevRight!: [number, number, number]
  prevUp!: [number, number, number]
  prevEyeRel!: [number, number, number]
  prevCam!: { eye: [number, number, number]; forward: [number, number, number]; right: [number, number, number]; up: [number, number, number]; tanHalf: number; }
  prevAspect!: number
  fineScale!: number
  detail!: number
  day!: number
  direct!: number
  low!: number
  under!: boolean
  rain!: number
  roofed!: number
  cloud!: number
  fog!: number
  front!: number
  lightEyeX: number | undefined
  lightFog = 0
  froxelsOwnFog!: boolean
  skyGain!: Float32Array<ArrayBuffer>
  air!: Air
  beacons!: readonly Beacon[]
  span!: Span | null
  neonLights!: readonly NeonLight[]
  neonGain!: number
  moon!: Moon
  pickFormat!: GPUTextureFormat
  pointTexture!: GPUTexture
  pointDepthTex!: GPUTexture
  point!: Target
  pointRead!: GPUBuffer
  self!: Marcher
}

/** Weak registry linking live `Marcher` handles to internal `MarchState` for dev/Studio tooling (zero production overhead). */
export const marchStates = new WeakMap<object, MarchState>()

