// Phase 4A (#1776): Raytraced tile-binned Dynamic Sparse Brick Volume (SBV) renderer,
// 2-pass Reversed-Z Hi-Z occlusion culler, coarse pool-pressure LOD fallback controller,
// and incremental `sun.ts` moving shadow caster.
//
// Reads directly from the unified `4^3` paged GPU brick pool (`?brickmap=paged`) using the
// pinned 64-byte (`16 x u32`) `DynamicSbvDesc` ABI contract shared with Rust physics (#1777).
// Baseline WebGPU only: <= 8 storage buffers per shader stage, atomic<u32>, zero steady-state GC.

import { DEPTH, FAR, NEAR, viewProjection, type Target } from '../probe/gpu.ts'
import {
  DYNAMIC_SBV_CELLS_PER_METRE,
  DYNAMIC_SBV_DESC_BYTES,
  DYNAMIC_SBV_DESC_WORDS,
  DYNAMIC_SBV_FLAGS,
  DYNAMIC_SBV_MAX_ACTIVE,
  SBV_WORD_BODY_ID,
  SBV_WORD_EXTENTS_PACKED,
  SBV_WORD_FLAGS_LOD,
  SBV_WORD_LOCAL_ORIGIN_X,
  SBV_WORD_POOL_ROOT,
  SBV_WORD_POS_X,
  SBV_WORD_POS_Y,
  SBV_WORD_POS_Z,
  SBV_WORD_QUAT_W,
  SBV_WORD_QUAT_X,
  SBV_WORD_QUAT_Y,
  SBV_WORD_QUAT_Z,
  SBV_WORD_VOXEL_SCALE,
  evaluateDynamicSbvLod,
  packDynamicSbvDesc,
  sbvWorldBoundsCells,
  unpackExtents,
  unpackFlags,
  unpackLod,
  type DynamicSbvInput,
  type DynamicSbvPressureLevel,
} from './dynamic-sbv-desc.ts'
import {
  DYNAMIC_SBV_BIN_WGSL,
  DYNAMIC_SBV_CULL_WGSL,
  DYNAMIC_SBV_SUN_WGSL,
  DYNAMIC_SBV_TRACE_WGSL,
} from './dynamic-sbv-wgsl.ts'
import { writeFrustumPlanesFromCamera, type GpuCamera } from './gpu-particles.ts'
import { createHiZPyramid, warmHizPipelines, type HiZSnapshot } from './hiz-cull.ts'
import { VELOCITY_FORMAT } from './march/config.ts'
import type { View } from './march/types.ts'
import {
  createComputePipelineAsync,
  createRenderPipelineAsync,
} from './pipeline-registry.ts'
import { SUN_TILE, type SunMaps, type SunTile } from './sun.ts'

export const SBV_TILE_SIZE = 8
export const SBV_TILE_STRIDE = 16
export const SBV_SUN_MAX_TILES = 16
const SBV_SUN_CACHE_SLOTS = 32

const FRAME_U_BYTES = 336
const META_FLOATS = 32
const META_BYTES = META_FLOATS * 4 // 128 B per SBV
const CULL_HEADER_WORDS = 8
const CULL_STATE_BYTES = (
  CULL_HEADER_WORDS
  + DYNAMIC_SBV_MAX_ACTIVE // status
  + DYNAMIC_SBV_MAX_ACTIVE // visibleIdx
  + DYNAMIC_SBV_MAX_ACTIVE * 4 // tileRects
  + DYNAMIC_SBV_MAX_ACTIVE * 4 // depthRange
) * 4
const SUN_U_BYTES = 64 + SBV_SUN_MAX_TILES * 32 // 576 B
const TELEPORT_CELLS_SQ = 200 * 200 // 20 m single-frame jump resets temporal history

export interface DynamicSbvRendererOptions {
  /** Scene HDR color target format (defaults to `'rgba16float'`). */
  readonly format?: GPUTextureFormat
  /** Constrained memory tier (phones / <= 112 MiB brick pool): triggers coarser LOD earlier under pressure. */
  readonly constrained?: boolean
  /** Hi-Z pyramid cap dimensions (defaults to `512x256` desktop, `256x128` constrained). */
  readonly hizMaxWidth?: number
  readonly hizMaxHeight?: number
}

export interface DynamicSbvRenderOptions {
  /** Unified paged GPU brick pool buffer (`world.poolBuffer`). */
  readonly poolBuffer: GPUBuffer
  /** Marcher `Globals` uniform buffer (`march.globals`). */
  readonly globalsBuffer: GPUBuffer
  /** Marcher `Looks` uniform buffer (`march.looks`). */
  readonly looksBuffer: GPUBuffer
  /** Sun shadow map 2D-array view (`march.sun.all`). */
  readonly sunMapView: GPUTextureView
  /** Marcher `LocalLights` uniform buffer (`march.localLights.buffer`). */
  readonly localLightsBuffer: GPUBuffer
  /** Frame world anchor in 10 cm cells (`Math.floor(eye / 64) * 64`). */
  readonly anchor: readonly [number, number, number]
  /** Optional `rg16float` scene velocity attachment for TAA motion vectors. */
  readonly velocityView?: GPUTextureView | null
  /** Halton(2, 3) sub-pixel jitter in render pixels (`[-0.5, 0.5]`). */
  readonly jitterPx?: readonly [number, number]
  /** True on camera cuts / teleports / first frame to suppress stale Hi-Z and emit `(2, 2)` velocity sentinel. */
  readonly resetHistory?: boolean
  /**
   * True for auxiliary/secondary camera draws (`march.renderAuxView`): renders frustum-visible SBVs
   * without reading, mutating, or swapping main-camera TAA pose history or Hi-Z pyramids.
   */
  readonly preserveHistory?: boolean
  /** Optional override for GPU paged pool occupancy ratio `[0..1]`; defaults to value set via `setPoolPressure`. */
  readonly poolUsageRatio?: number
  /** Optional disable for 2-pass Hi-Z (diagnostic A/B). Default `true`. */
  readonly hizEnabled?: boolean
  /** Optional render target format override (e.g. `'rgba8unorm'` in standalone tests). */
  readonly format?: GPUTextureFormat
}

export interface DynamicSbvSunCastOptions {
  readonly poolBuffer: GPUBuffer
  readonly anchor: readonly [number, number, number]
  readonly eye: readonly [number, number, number]
  readonly sunFar: number
  readonly fineSun?: boolean
  /** Optional explicit list of `SunTile`s to overlay; when omitted, overlays all drawn level-0/1 tiles overlapping active casters. */
  readonly tiles?: readonly SunTile[]
  /** Optional pool usage ratio override for coarse shadow LOD under pressure. */
  readonly poolUsageRatio?: number
}

export interface DynamicSbvStats {
  readonly activeCount: number
  readonly shadowCasterCount: number
  readonly pressureLevel: DynamicSbvPressureLevel
  readonly poolUsageRatio: number
  readonly demotedCount: number
  readonly maxEffectiveLod: number
  readonly constrained: boolean
  readonly tilesX: number
  readonly tilesY: number
  readonly lastSunTiles: number
  readonly hasPrevHiZ: boolean
  readonly ready: boolean
  readonly destroyed: boolean
}

export interface DynamicSbvCullReadback {
  readonly pass1Visible: number
  readonly pass1Occluded: number
  readonly pass2Visible: number
  readonly activeTilesPass1: number
  readonly activeTilesPass2: number
  readonly statuses: Uint32Array
  readonly tileRects: Uint32Array
}

export interface DynamicSbvRawOptions {
  /** Shared f64 world-space origin (in metres) added to descriptor f32 `pos` (region-relative poses at UTM scale). */
  readonly originMetres?: readonly [number, number, number]
  /** Optional authoritative f64 world positions (`3 * count` metres) overriding descriptor f32 `pos` at UTM scale. */
  readonly positionsF64?: Float64Array
}

export interface DynamicSbvRenderer {
  /** Resolves when all compute and render pipelines (including the Hi-Z pyramid) have compiled. */
  warm(): Promise<void>
  /** True once all pipelines are compiled and ready to execute. */
  readonly ready: boolean
  /** Number of active Dynamic SBVs staged for the current frame. */
  readonly count: number
  /** True when one or more `sun.ts` tiles currently hold cached clean static depth awaiting restore or update. */
  readonly hasActiveSunOverlays: boolean
  /** Sets active Dynamic SBVs from high-level JS objects (preserving f64 world positions on CPU). */
  setVolumes(volumes: readonly DynamicSbvInput[]): void
  /**
   * Sets active Dynamic SBVs directly from a raw 64-byte-strided `Uint32Array` (e.g. zero-copy view
   * of Rust Wasm physics output from Phase 4B `#1777`). Pass `originMetres` (shared f64 region origin)
   * or `positionsF64` (authoritative f64 sidecar) to preserve sub-millimetre precision at UTM scale.
   */
  setRawDescriptors(words: Uint32Array, count?: number, options?: DynamicSbvRawOptions): void
  /** Clears all active Dynamic SBVs and invalidates temporal pose/Hi-Z history (zero GPU cost when empty). */
  clear(): void
  /** Advances temporal frame history on an empty main-camera frame so reappearing body IDs emit `(2, 2)` velocity. */
  noteEmptyFrame(): void
  /** Updates GPU paged brick-pool pressure ratio (`committedBytes / capacityBytes`) and constrained flag. */
  setPoolPressure(committedBytes: number, capacityBytes: number, constrained?: boolean): void
  /** Returns tight world-space AABBs `[minX, minY, minZ, maxX, maxY, maxZ]` (cells) of all active shadow-casting SBVs. */
  shadowCasterBounds(): readonly (readonly [number, number, number, number, number, number])[]
  /**
   * Runs Pass 1 (frustum + prev-frame Reversed-Z Hi-Z cull -> 8x8 tile bin -> indirect raytrace),
   * updates current-frame Reversed-Z Hi-Z from `to.depth`, then runs Pass 2 (disocclusion recovery ->
   * indirect 8x8 tile bin -> indirect raytrace) when a previous pyramid was available.
   */
  render(encoder: GPUCommandEncoder, to: Target, view: View, opts: DynamicSbvRenderOptions): boolean
  /**
   * Stamps raytraced moving shadows of active `CAST_SHADOW` Dynamic SBVs onto the overlapped `64x64`
   * `sun.ts` sun-map tiles so polygon vehicles (`hero-mesh`, `husk-view`) and the world receive real moving shadows.
   */
  castSunShadows(encoder: GPUCommandEncoder, sunMaps: SunMaps, opts: DynamicSbvSunCastOptions): number
  /** Diagnostic GPU readback of Pass-1/Pass-2 culling counters, per-SBV status, and indirect active tile counts. */
  readCullTelemetry(): Promise<DynamicSbvCullReadback>
  /** Diagnostic GPU readback of the latest `8x8` tile-bin table (`tilesX * tilesY * 16` words). */
  readTileBins(): Promise<{ readonly tilesX: number; readonly tilesY: number; readonly words: Uint32Array }>
  /** Zero-GC host telemetry snapshot. */
  stats(): DynamicSbvStats
  /** Releases all GPU textures, buffers, and Hi-Z pyramids cleanly (Studio teardown safe). */
  destroy(): void
}

interface StoredPose {
  px: number; py: number; pz: number
  qx: number; qy: number; qz: number; qw: number
  frame: number
}

interface SbvLayouts {
  readonly cullBgl: GPUBindGroupLayout
  readonly binBgl: GPUBindGroupLayout
  readonly traceBgl0: GPUBindGroupLayout
  readonly traceBgl1: GPUBindGroupLayout
  readonly sunBgl: GPUBindGroupLayout
  readonly cullPl: GPUPipelineLayout
  readonly binPl: GPUPipelineLayout
  readonly tracePl: GPUPipelineLayout
  readonly sunPl: GPUPipelineLayout
  readonly cullMod: GPUShaderModule
  readonly binMod: GPUShaderModule
  readonly sunMod: GPUShaderModule
  readonly traceMod: GPUShaderModule
}

/**
 * Everything the renderer's pipelines are made against, once a device (#1878). The loader's pipelines-only warmup
 * (`warmDynamicSbvPipelines`) and every renderer share it, so a phone compiles the pipelines behind the loader without
 * allocating the renderer's buffers, sun scratch texture or Hi-Z pyramids.
 */
const sbvLayoutMemo = new WeakMap<GPUDevice, SbvLayouts>()

function sbvLayoutsFor(device: GPUDevice): SbvLayouts {
  let made = sbvLayoutMemo.get(device)
  if (!made) {
  const cullBgl = device.createBindGroupLayout({
    label: 'dynamic-sbv-cull-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: FRAME_U_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
    ],
  })
  const binBgl = device.createBindGroupLayout({
    label: 'dynamic-sbv-bin-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: FRAME_U_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const traceStage = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT
  const traceBgl0 = device.createBindGroupLayout({
    label: 'dynamic-sbv-trace-bgl0',
    entries: [
      { binding: 0, visibility: traceStage, buffer: { type: 'uniform', minBindingSize: FRAME_U_BYTES } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ],
  })
  const traceBgl1 = device.createBindGroupLayout({
    label: 'dynamic-sbv-trace-bgl1',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: 4608 } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
    ],
  })
  const sunBgl = device.createBindGroupLayout({
    label: 'dynamic-sbv-sun-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: SUN_U_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float', viewDimension: '2d-array' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float', viewDimension: '2d-array' } },
    ],
  })

  const cullPl = device.createPipelineLayout({ label: 'dynamic-sbv-cull-pl', bindGroupLayouts: [cullBgl] })
  const binPl = device.createPipelineLayout({ label: 'dynamic-sbv-bin-pl', bindGroupLayouts: [binBgl] })
  const tracePl = device.createPipelineLayout({ label: 'dynamic-sbv-trace-pl', bindGroupLayouts: [traceBgl0, traceBgl1] })
  const sunPl = device.createPipelineLayout({ label: 'dynamic-sbv-sun-pl', bindGroupLayouts: [sunBgl] })
    made = {
      cullBgl, binBgl, traceBgl0, traceBgl1, sunBgl, cullPl, binPl, tracePl, sunPl,
      cullMod: device.createShaderModule({ label: 'dynamic-sbv-cull-mod', code: DYNAMIC_SBV_CULL_WGSL }),
      binMod: device.createShaderModule({ label: 'dynamic-sbv-bin-mod', code: DYNAMIC_SBV_BIN_WGSL }),
      sunMod: device.createShaderModule({ label: 'dynamic-sbv-sun-mod', code: DYNAMIC_SBV_SUN_WGSL }),
      traceMod: device.createShaderModule({ label: 'dynamic-sbv-trace-mod', code: DYNAMIC_SBV_TRACE_WGSL }),
    }
    sbvLayoutMemo.set(device, made)
  }
  return made
}

/** Memoises an async build per device and key, forgetting it if it fails so the next caller builds again. */
function memoPerDevice<T>(table: WeakMap<GPUDevice, Map<string, Promise<T>>>, device: GPUDevice, key: string, build: () => Promise<T>): Promise<T> {
  let byKey = table.get(device)
  if (!byKey) { byKey = new Map(); table.set(device, byKey) }
  let made = byKey.get(key)
  if (!made) {
    const building = build()
    made = building
    byKey.set(key, building)
    building.catch(() => { if (byKey.get(key) === building) byKey.delete(key) })
  }
  return made
}

interface SbvComputePipelines {
  readonly cull1: GPUComputePipeline
  readonly cull2: GPUComputePipeline
  readonly bin: GPUComputePipeline
  readonly sun: GPUComputePipeline
}
const sbvComputeMemo = new WeakMap<GPUDevice, Map<string, Promise<SbvComputePipelines>>>()
const sbvTraceMemo = new WeakMap<GPUDevice, Map<string, Promise<GPURenderPipeline>>>()

function sbvComputePipelinesFor(device: GPUDevice): Promise<SbvComputePipelines> {
  return memoPerDevice(sbvComputeMemo, device, 'compute', async () => {
    const { cullPl, binPl, sunPl, cullMod, binMod, sunMod } = sbvLayoutsFor(device)
    const [cull1, cull2, bin, sun] = await Promise.all([
      createComputePipelineAsync(device, {
        label: 'dynamic-sbv-cull-pass1',
        layout: cullPl,
        compute: { module: cullMod, entryPoint: 'cs_sbv_cull_pass1' },
      }, { warmPhase: 'first5m', shaderId: 'dynamic-sbv-cull1' }),
      createComputePipelineAsync(device, {
        label: 'dynamic-sbv-cull-pass2',
        layout: cullPl,
        compute: { module: cullMod, entryPoint: 'cs_sbv_cull_pass2' },
      }, { warmPhase: 'first5m', shaderId: 'dynamic-sbv-cull2' }),
      createComputePipelineAsync(device, {
        label: 'dynamic-sbv-bin-tiles',
        layout: binPl,
        compute: { module: binMod, entryPoint: 'cs_sbv_bin_tiles' },
      }, { warmPhase: 'first5m', shaderId: 'dynamic-sbv-bin' }),
      createComputePipelineAsync(device, {
        label: 'dynamic-sbv-sun-overlay',
        layout: sunPl,
        compute: { module: sunMod, entryPoint: 'cs_sbv_sun_overlay' },
      }, { warmPhase: 'first5m', shaderId: 'dynamic-sbv-sun' }),
    ])
    return { cull1, cull2, bin, sun }
  })
}

function sbvTracePipelineFor(device: GPUDevice, fmt: GPUTextureFormat, vel: boolean): Promise<GPURenderPipeline> {
  const key = `${fmt}:${vel ? 1 : 0}`
  return memoPerDevice(sbvTraceMemo, device, key, () => {
    const { tracePl, traceMod } = sbvLayoutsFor(device)
    return createRenderPipelineAsync(device, {
      label: `dynamic-sbv-trace-${key}`,
      layout: tracePl,
      vertex: { module: traceMod, entryPoint: 'vs_sbv_tile' },
      fragment: {
        module: traceMod,
        entryPoint: vel ? 'fs_sbv_trace_vel' : 'fs_sbv_trace',
        targets: vel ? [{ format: fmt }, { format: VELOCITY_FORMAT }] : [{ format: fmt }],
      },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' },
    }, { warmPhase: 'first5m', shaderId: `dynamic-sbv-trace-${vel ? 'vel' : 'col'}` })
  })
}

/**
 * Compiles the Dynamic SBV pipelines (cull, bin, sun, the two trace pipelines for `format`) and the Hi-Z SPD pair, and
 * allocates no buffer or texture, so a phone's loader holds pipeline objects alone until a body is first drawn (#1878).
 */
export async function warmDynamicSbvPipelines(device: GPUDevice, format: GPUTextureFormat): Promise<void> {
  await Promise.all([
    warmHizPipelines(device),
    sbvComputePipelinesFor(device),
    sbvTracePipelineFor(device, format, false),
    sbvTracePipelineFor(device, format, true),
  ])
}

/**
 * Creates a persistent, fixed-budget Dynamic SBV renderer + 2-pass Reversed-Z Hi-Z culler +
 * 8x8 tile binner + `sun.ts` moving shadow caster.
 */
export function createDynamicSbvRenderer(
  device: GPUDevice,
  options: DynamicSbvRendererOptions = {},
): DynamicSbvRenderer {
  const defaultFormat: GPUTextureFormat = options.format ?? 'rgba16float'
  let constrained = Boolean(options.constrained)
  const hizMaxW = options.hizMaxWidth ?? (constrained ? 256 : 512)
  const hizMaxH = options.hizMaxHeight ?? (constrained ? 128 : 256)

  // Pass 1 finishes reading last frame's depth before the SPD pass overwrites it.
  // Separate passes on the same encoder order these uses, so both cull groups keep a stable view.
  const hiz = createHiZPyramid(device, { maxWidth: hizMaxW, maxHeight: hizMaxH })

  // ── Bind Group Layouts (one set per device, shared with the pipelines-only warmup, #1878) ──
  const { cullBgl, binBgl, traceBgl0, traceBgl1, sunBgl } = sbvLayoutsFor(device)

  // ── Fixed-Budget Pre-Allocated GPU Buffers (zero runtime allocation / OOM-safe) ──
  const descBuf = device.createBuffer({
    label: 'dynamic-sbv-descs',
    size: DYNAMIC_SBV_MAX_ACTIVE * DYNAMIC_SBV_DESC_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const metaBuf = device.createBuffer({
    label: 'dynamic-sbv-meta',
    size: DYNAMIC_SBV_MAX_ACTIVE * META_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const sunMetaBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-meta',
    size: DYNAMIC_SBV_MAX_ACTIVE * META_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const frameUBuf1 = device.createBuffer({
    label: 'dynamic-sbv-frame-u1',
    size: 352,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const frameUBuf2 = device.createBuffer({
    label: 'dynamic-sbv-frame-u2',
    size: 352,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const cullStateBuf = device.createBuffer({
    label: 'dynamic-sbv-cull-state',
    size: CULL_STATE_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const binIndirect1 = device.createBuffer({
    label: 'dynamic-sbv-bin-ind1',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  const binIndirect2 = device.createBuffer({
    label: 'dynamic-sbv-bin-ind2',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
  })
  const drawIndirect1 = device.createBuffer({
    label: 'dynamic-sbv-draw-ind1',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const drawIndirect2 = device.createBuffer({
    label: 'dynamic-sbv-draw-ind2',
    size: 16,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const resetZero32 = device.createBuffer({
    label: 'dynamic-sbv-zero32',
    size: 32,
    usage: GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true,
  })
  new Uint32Array(resetZero32.getMappedRange()).fill(0)
  resetZero32.unmap()

  const resetDraw4 = device.createBuffer({
    label: 'dynamic-sbv-reset-draw4',
    size: 16,
    usage: GPUBufferUsage.COPY_SRC,
    mappedAtCreation: true,
  })
  new Uint32Array(resetDraw4.getMappedRange()).set([4, 0, 0, 0])
  resetDraw4.unmap()

  const sunUBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-u',
    size: SUN_U_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const sunCasterIdxBuf = device.createBuffer({
    label: 'dynamic-sbv-sun-casters',
    size: DYNAMIC_SBV_MAX_ACTIVE * 4,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  const sunScratchTex = device.createTexture({
    label: 'dynamic-sbv-sun-scratch',
    size: [SUN_TILE, SUN_TILE, SBV_SUN_CACHE_SLOTS],
    format: 'r32float',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING,
  })
  const sunScratchView = sunScratchTex.createView({ dimension: '2d-array' })
  interface SunCacheEntry {
    active: boolean
    sunMaps: SunMaps | null
    tradeEpoch: number
    level: number
    slotX: number
    slotY: number
    tx: number
    ty: number
    staticGen: number
  }
  const sunCacheSlots: SunCacheEntry[] = Array.from({ length: SBV_SUN_CACHE_SLOTS }, () => ({
    active: false,
    sunMaps: null,
    tradeEpoch: 0,
    level: 0,
    slotX: 0,
    slotY: 0,
    tx: 0,
    ty: 0,
    staticGen: 0,
  }))
  // A slot owns a clean backup only while the same world tile and generation occupy it.
  function releaseSlot(encoder: GPUCommandEncoder, layer: number): void {
    const entry = sunCacheSlots[layer]
    const maps = entry.sunMaps
    if (maps && entry.tradeEpoch === maps.tradeEpoch) {
      const gen = maps.tileStaticGen(entry.level, entry.slotX, entry.slotY, entry.tx, entry.ty)
      if (gen && gen === entry.staticGen) {
        encoder.copyTextureToTexture(
          { texture: sunScratchTex, origin: [0, 0, layer] },
          { texture: maps.texture, origin: [entry.slotX * SUN_TILE, entry.slotY * SUN_TILE, entry.level] },
          [SUN_TILE, SUN_TILE, 1],
        )
      }
      if (gen) maps.clearDynamicShadowTile(entry.level, entry.slotX, entry.slotY)
    }
    entry.active = false
    entry.sunMaps = null
  }

  const assignedCacheLayers = new Int32Array(SBV_SUN_MAX_TILES)

  // Grow-only tile buffers sized to viewport tilesX * tilesY.
  let tileBinsBuf: GPUBuffer | null = null
  let activeTilesBuf: GPUBuffer | null = null
  let tileCap = 0
  let curTilesX = 0
  let curTilesY = 0
  let binBg1: GPUBindGroup | null = null
  let binBg2: GPUBindGroup | null = null
  let cachedTracePool: GPUBuffer | null = null
  let traceBg0Pass1: GPUBindGroup | null = null
  let traceBg0Pass2: GPUBindGroup | null = null
  let cachedSunPool: GPUBuffer | null = null
  let cachedSunOut: GPUTextureView | null = null
  let cachedSunBg: GPUBindGroup | null = null
  const cullGroups = [new WeakMap<GPUTextureView, GPUBindGroup>(), new WeakMap<GPUTextureView, GPUBindGroup>()]
  let cachedTrace1Key: { g: GPUBuffer; l: GPUBuffer; s: GPUTextureView; ll: GPUBuffer } | null = null
  let cachedTrace1Bg: GPUBindGroup | null = null

  function ensureTileBuffers(w: number, h: number): void {
    const tx = Math.max(1, Math.ceil(w / SBV_TILE_SIZE))
    const ty = Math.max(1, Math.ceil(h / SBV_TILE_SIZE))
    curTilesX = tx
    curTilesY = ty
    const need = tx * ty
    if (tileBinsBuf && activeTilesBuf && need <= tileCap) return
    const nextCap = Math.max(need, tileCap * 2, 1024)
    if (tileBinsBuf && activeTilesBuf) {
      const bins = tileBinsBuf, tiles = activeTilesBuf
      const retire = () => { bins.destroy(); tiles.destroy() }
      // Include draws recorded earlier in this turn in the fence.
      queueMicrotask(() => { void device.queue.onSubmittedWorkDone().then(retire, retire) })
    }
    tileBinsBuf = device.createBuffer({
      label: 'dynamic-sbv-tile-bins',
      size: nextCap * SBV_TILE_STRIDE * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    activeTilesBuf = device.createBuffer({
      label: 'dynamic-sbv-active-tiles',
      size: nextCap * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })
    tileCap = nextCap
    binBg1 = device.createBindGroup({
      label: 'dynamic-sbv-bin-bg1',
      layout: binBgl,
      entries: [
        { binding: 0, resource: { buffer: frameUBuf1 } },
        { binding: 1, resource: { buffer: cullStateBuf } },
        { binding: 2, resource: { buffer: tileBinsBuf } },
        { binding: 3, resource: { buffer: activeTilesBuf } },
        { binding: 4, resource: { buffer: drawIndirect1 } },
      ],
    })
    binBg2 = device.createBindGroup({
      label: 'dynamic-sbv-bin-bg2',
      layout: binBgl,
      entries: [
        { binding: 0, resource: { buffer: frameUBuf2 } },
        { binding: 1, resource: { buffer: cullStateBuf } },
        { binding: 2, resource: { buffer: tileBinsBuf } },
        { binding: 3, resource: { buffer: activeTilesBuf } },
        { binding: 4, resource: { buffer: drawIndirect2 } },
      ],
    })
    cachedTracePool = null
    traceBg0Pass1 = null
    traceBg0Pass2 = null
  }

  // ── Pipelines (all registered through pipeline-registry.ts with warmPhase: 'first5m', made by `warm()` behind the loader, #1878) ──
  let cullPass1Pipe: GPUComputePipeline | null = null
  let cullPass2Pipe: GPUComputePipeline | null = null
  let binPipe: GPUComputePipeline | null = null
  let sunPipe: GPUComputePipeline | null = null
  const tracePipes = new Map<string, GPURenderPipeline>()
  let warmPromise: Promise<void> | null = null
  let destroyed = false

  function tracePipeKey(fmt: GPUTextureFormat, vel: boolean): string {
    return `${fmt}:${vel ? 1 : 0}`
  }

  /** The trace pipeline for a format; the device-wide memo shares one in-flight compile between every caller (#1878). */
  function ensureTracePipeline(fmt: GPUTextureFormat, vel: boolean): Promise<GPURenderPipeline> {
    const key = tracePipeKey(fmt, vel)
    const hit = tracePipes.get(key)
    if (hit) return Promise.resolve(hit)
    return sbvTracePipelineFor(device, fmt, vel).then((pipe) => {
      if (!destroyed) tracePipes.set(key, pipe)
      return pipe
    })
  }

  const warm = (): Promise<void> => {
    if (cullPass1Pipe && cullPass2Pipe && binPipe && sunPipe && tracePipes.has(tracePipeKey(defaultFormat, false))) {
      return Promise.resolve()
    }
    if (warmPromise) return warmPromise
    const warming: Promise<void> = Promise.all([
      hiz.warm(),
      sbvComputePipelinesFor(device),
      ensureTracePipeline(defaultFormat, false),
      ensureTracePipeline(defaultFormat, true),
    ]).then(([, compute]) => {
      if (!destroyed) {
        cullPass1Pipe = compute.cull1
        cullPass2Pipe = compute.cull2
        binPipe = compute.bin
        sunPipe = compute.sun
      }
    }).catch((err: unknown) => {
      // A failed warmup is forgotten so the next `warm()` builds what is missing instead of replaying the rejection.
      if (warmPromise === warming) warmPromise = null
      throw err
    })
    warmPromise = warming
    return warming
  }

  // ── Pre-Allocated Host Scratch Arrays (Zero Steady-State GC) ──
  const descRaw = new ArrayBuffer(DYNAMIC_SBV_MAX_ACTIVE * DYNAMIC_SBV_DESC_BYTES)
  const descU32 = new Uint32Array(descRaw)
  const descF32 = new Float32Array(descRaw)
  const descI32 = new Int32Array(descRaw)
  // Full f64 world positions in metres (preserves SF-scale precision before anchor subtraction).
  const posF64 = new Float64Array(DYNAMIC_SBV_MAX_ACTIVE * 3)
  let activeCount = 0
  let descsDirty = false

  const metaRaw = new ArrayBuffer(DYNAMIC_SBV_MAX_ACTIVE * META_BYTES)
  const metaF32 = new Float32Array(metaRaw)
  const metaU32 = new Uint32Array(metaRaw)
  const sunMetaRaw = new ArrayBuffer(DYNAMIC_SBV_MAX_ACTIVE * META_BYTES)
  const sunMetaF32 = new Float32Array(sunMetaRaw)
  const sunMetaU32 = new Uint32Array(sunMetaRaw)
  const sunCasterIndices = new Uint32Array(DYNAMIC_SBV_MAX_ACTIVE)
  const emptyTiles: readonly SunTile[] = []
  const lastCasterWords = new Uint32Array(descU32.length)
  const lastCasterPositions = new Float64Array(posF64.length)
  const lastCasterLods = new Uint32Array(DYNAMIC_SBV_MAX_ACTIVE)
  const lastSunAnchor = new Float64Array(3)
  let lastCasterCount = 0
  let lastFineSun = false

  // Compare the actual caster inputs, including f64 sidecars and camera-dependent LOD.
  // Physics republishes descriptors even at rest. A dirty upload alone says nothing about motion.
  function sameCasters(count: number, maps: SunMaps, opts: DynamicSbvSunCastOptions): boolean {
    if (count !== lastCasterCount || cachedSunPool !== opts.poolBuffer || cachedSunOut !== maps.all ||
        lastFineSun !== Boolean(opts.fineSun) || sunUF32[3] !== Math.fround(opts.sunFar)) return false
    for (let k = 0; k < 3; k++) {
      if (lastSunAnchor[k] !== opts.anchor[k] || sunUF32[k] !== Math.fround(maps.s[k]) ||
          sunUF32[k + 4] !== Math.fround(maps.u[k]) || sunUF32[k + 8] !== Math.fround(maps.v[k])) return false
    }
    for (let c = 0; c < count; c++) {
      const i = sunCasterIndices[c]
      if (lastCasterLods[c] !== sunMetaU32[i * META_FLOATS + 15]) return false
      for (let k = 0; k < 3; k++) {
        if (lastCasterPositions[c * 3 + k] !== posF64[i * 3 + k]) return false
      }
      for (let k = 0; k < DYNAMIC_SBV_DESC_WORDS; k++) {
        if (lastCasterWords[c * DYNAMIC_SBV_DESC_WORDS + k] !== descU32[i * DYNAMIC_SBV_DESC_WORDS + k]) return false
      }
    }
    return true
  }

  const sunURaw = new ArrayBuffer(SUN_U_BYTES)
  const sunUF32 = new Float32Array(sunURaw)
  const sunUU32 = new Uint32Array(sunURaw)

  const frameURaw = new ArrayBuffer(352)
  const frameUF32 = new Float32Array(frameURaw)
  const frameUU32 = new Uint32Array(frameURaw)
  const frustumScratch = new Float32Array(24)
  const boundsScratch: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  const posScratch: [number, number, number] = [0, 0, 0]
  const quatScratch: [number, number, number, number] = [0, 0, 0, 1]
  const originScratch: [number, number, number] = [0, 0, 0]
  const lodPolicy = { poolUsageRatio: 0, constrained, activeCount: 0, distanceCells: 0, baseLod: 0 }
  const lodResult = { effectiveLod: 0, pressureLevel: 'normal' as DynamicSbvPressureLevel, demotedByPressure: false }
  const noJitter = [0, 0] as const
  const extScratch: [number, number, number] = [0, 0, 0]
  let boundsDirty = true
  const shadowBoundsPool: [number, number, number, number, number, number][] = Array.from(
    { length: DYNAMIC_SBV_MAX_ACTIVE },
    () => [0, 0, 0, 0, 0, 0],
  )
  const shadowBoundsList: [number, number, number, number, number, number][] = []

  // Per-body temporal pose history (keyed by body_id) for exact TAA motion vectors.
  const prevPoses = new Map<number, StoredPose>()
  let frameSeq = 0
  let hasPrevCam = false
  let prevCamEye: [number, number, number] = [0, 0, 0]
  let prevCamFwd: [number, number, number] = [0, 0, -1]
  let prevCamRight: [number, number, number] = [1, 0, 0]
  let prevCamUp: [number, number, number] = [0, 1, 0]
  let prevCamTanHalf = 1
  let prevCamAspect = 1
  let prevRenderW = 0
  let prevRenderH = 0
  let hasPrevHiZ = false
  const relEyeScratch: [number, number, number] = [0, 0, 0]
  const prevRelEyeScratch: [number, number, number] = [0, 0, 0]
  const gpuCamScratch: GpuCamera = {
    eye: relEyeScratch,
    forward: [0, 0, -1],
    right: [1, 0, 0],
    up: [0, 1, 0],
    tanHalf: 1,
  }
  const prevGpuCamScratch: GpuCamera = {
    eye: prevRelEyeScratch,
    forward: prevCamFwd,
    right: prevCamRight,
    up: prevCamUp,
    tanHalf: 1,
  }

  let poolUsageRatio = 0
  let lastPressureLevel: DynamicSbvPressureLevel = 'normal'
  let lastDemotedCount = 0
  let lastMaxEffectiveLod = 0
  let lastShadowCasterCount = 0
  let lastSunTiles = 0

  function resetTemporal(): void {
    prevPoses.clear()
    frameSeq = 0
    hasPrevHiZ = false
    hasPrevCam = false
  }

  function readBounds(i: number, out: typeof boundsScratch): void {
    const d = i * DYNAMIC_SBV_DESC_WORDS
    const scale = descF32[d + SBV_WORD_VOXEL_SCALE]
    for (let k = 0; k < 3; k++) {
      posScratch[k] = posF64[i * 3 + k]
      originScratch[k] = descI32[d + SBV_WORD_LOCAL_ORIGIN_X + k]
    }
    for (let k = 0; k < 4; k++) quatScratch[k] = descF32[d + SBV_WORD_QUAT_X + k]
    unpackExtents(descU32[d + SBV_WORD_EXTENTS_PACKED], extScratch)
    sbvWorldBoundsCells(posScratch, scale > 1e-5 ? scale : 0.1, quatScratch, originScratch, extScratch, out)
  }

  function prunePose(st: StoredPose, id: number): void {
    if (st.frame !== frameSeq) prevPoses.delete(id)
  }

  function rebuildMeta(
    targetF32: Float32Array,
    targetU32: Uint32Array,
    anchor: readonly [number, number, number],
    eyeCells: readonly [number, number, number],
    usage: number,
    recordHistory: boolean,
    resetHistory: boolean,
  ): number {
    const ax = anchor[0], ay = anchor[1], az = anchor[2]
    let demoted = 0
    let maxLod = 0
    let pressureLevel: DynamicSbvPressureLevel = 'normal'
    let shadowCasters = 0

    for (let i = 0; i < activeCount; i++) {
      const dOff = i * DYNAMIC_SBV_DESC_WORDS
      const mOff = i * META_FLOATS
      const bodyId = descU32[dOff + SBV_WORD_BODY_ID]
      const poolRoot = descU32[dOff + SBV_WORD_POOL_ROOT]
      const flagsLod = descU32[dOff + SBV_WORD_FLAGS_LOD]
      const baseFlags = unpackFlags(flagsLod)
      const baseLod = unpackLod(flagsLod)
      const voxelScale = descF32[dOff + SBV_WORD_VOXEL_SCALE]
      const cellScale = voxelScale > 1e-5 ? voxelScale * DYNAMIC_SBV_CELLS_PER_METRE : 1.0
      const invCellScale = 1.0 / cellScale
      const qx = descF32[dOff + SBV_WORD_QUAT_X]
      const qy = descF32[dOff + SBV_WORD_QUAT_Y]
      const qz = descF32[dOff + SBV_WORD_QUAT_Z]
      const qw = descF32[dOff + SBV_WORD_QUAT_W]
      const wxM = posF64[i * 3 + 0]
      const wyM = posF64[i * 3 + 1]
      const wzM = posF64[i * 3 + 2]
      const wxCells = wxM * DYNAMIC_SBV_CELLS_PER_METRE
      const wyCells = wyM * DYNAMIC_SBV_CELLS_PER_METRE
      const wzCells = wzM * DYNAMIC_SBV_CELLS_PER_METRE
      const relX = wxCells - ax
      const relY = wyCells - ay
      const relZ = wzCells - az

      readBounds(i, boundsScratch)
      const minX = boundsScratch[0] - ax
      const minY = boundsScratch[1] - ay
      const minZ = boundsScratch[2] - az
      const maxX = boundsScratch[3] - ax
      const maxY = boundsScratch[4] - ay
      const maxZ = boundsScratch[5] - az
      const cx = (minX + maxX) * 0.5
      const cy = (minY + maxY) * 0.5
      const cz = (minZ + maxZ) * 0.5
      const hx = extScratch[0] * 0.5 * cellScale
      const hy = extScratch[1] * 0.5 * cellScale
      const hz = extScratch[2] * 0.5 * cellScale
      const radius = Math.hypot(hx, hy, hz)

      const distCells = Math.hypot(
        (boundsScratch[0] + boundsScratch[3]) * 0.5 - eyeCells[0],
        (boundsScratch[1] + boundsScratch[4]) * 0.5 - eyeCells[1],
        (boundsScratch[2] + boundsScratch[5]) * 0.5 - eyeCells[2],
      )
      lodPolicy.poolUsageRatio = usage
      lodPolicy.constrained = constrained
      lodPolicy.activeCount = activeCount
      lodPolicy.distanceCells = distCells
      lodPolicy.baseLod = baseLod
      const lodDecision = evaluateDynamicSbvLod(lodPolicy, lodResult)
      if (lodDecision.demotedByPressure) demoted++
      if (lodDecision.effectiveLod > maxLod) maxLod = lodDecision.effectiveLod
      if (lodDecision.pressureLevel === 'critical') pressureLevel = 'critical'
      else if (lodDecision.pressureLevel === 'elevated' && pressureLevel === 'normal') pressureLevel = 'elevated'

      const effFlags = (baseFlags | (lodDecision.demotedByPressure ? DYNAMIC_SBV_FLAGS.COARSE_PRESSURE : 0)) >>> 0
      const isActive = (effFlags & DYNAMIC_SBV_FLAGS.ACTIVE) !== 0 && poolRoot !== 0
      if (isActive && (effFlags & DYNAMIC_SBV_FLAGS.CAST_SHADOW) !== 0) {
        sunCasterIndices[shadowCasters++] = i
      }

      // Resolve previous-frame pose in CURRENT anchor coordinates.
      let prevX = relX, prevY = relY, prevZ = relZ
      let pqx = qx, pqy = qy, pqz = qz, pqw = qw
      let hasPrev = 0
      if (isActive && !resetHistory && (effFlags & DYNAMIC_SBV_FLAGS.TELEPORTED) === 0) {
        const prev = prevPoses.get(bodyId)
        if (prev && prev.frame === frameSeq - 1) {
          const dx = wxCells - prev.px
          const dy = wyCells - prev.py
          const dz = wzCells - prev.pz
          if (dx * dx + dy * dy + dz * dz <= TELEPORT_CELLS_SQ) {
            prevX = prev.px - ax
            prevY = prev.py - ay
            prevZ = prev.pz - az
            pqx = prev.qx; pqy = prev.qy; pqz = prev.qz; pqw = prev.qw
            hasPrev = 1
          }
        }
      }
      if (recordHistory) {
        if (isActive) {
          let entry = prevPoses.get(bodyId)
          if (!entry) {
            entry = { px: wxCells, py: wyCells, pz: wzCells, qx, qy, qz, qw, frame: frameSeq }
            prevPoses.set(bodyId, entry)
          } else {
            entry.px = wxCells; entry.py = wyCells; entry.pz = wzCells
            entry.qx = qx; entry.qy = qy; entry.qz = qz; entry.qw = qw
            entry.frame = frameSeq
          }
        } else {
          prevPoses.delete(bodyId)
        }
      }

      targetF32[mOff + 0] = relX
      targetF32[mOff + 1] = relY
      targetF32[mOff + 2] = relZ
      targetF32[mOff + 3] = cellScale

      targetF32[mOff + 4] = prevX
      targetF32[mOff + 5] = prevY
      targetF32[mOff + 6] = prevZ
      targetF32[mOff + 7] = hasPrev

      targetF32[mOff + 8] = pqx
      targetF32[mOff + 9] = pqy
      targetF32[mOff + 10] = pqz
      targetF32[mOff + 11] = pqw

      targetF32[mOff + 12] = minX
      targetF32[mOff + 13] = minY
      targetF32[mOff + 14] = minZ
      targetU32[mOff + 15] = lodDecision.effectiveLod >>> 0

      targetF32[mOff + 16] = maxX
      targetF32[mOff + 17] = maxY
      targetF32[mOff + 18] = maxZ
      targetU32[mOff + 19] = effFlags >>> 0

      targetF32[mOff + 20] = cx
      targetF32[mOff + 21] = cy
      targetF32[mOff + 22] = cz
      targetF32[mOff + 23] = radius

      targetF32[mOff + 24] = hx
      targetF32[mOff + 25] = hy
      targetF32[mOff + 26] = hz
      targetF32[mOff + 27] = invCellScale

      targetF32[mOff + 28] = 0
      targetF32[mOff + 29] = 0
      targetF32[mOff + 30] = 0
      targetF32[mOff + 31] = 0
    }

    if (recordHistory) {
      lastPressureLevel = pressureLevel
      lastDemotedCount = demoted
      lastMaxEffectiveLod = maxLod
      lastShadowCasterCount = shadowCasters
      prevPoses.forEach(prunePose)
    }
    return shadowCasters
  }

  function flushDescs(): void {
    if (!descsDirty || activeCount <= 0) return
    device.queue.writeBuffer(descBuf, 0, descRaw, 0, activeCount * DYNAMIC_SBV_DESC_BYTES)
    descsDirty = false
  }

  function writeFrameUniform(
    view: View,
    anchor: readonly [number, number, number],
    w: number,
    h: number,
    hizSnap: HiZSnapshot | null,
    jitterPx: readonly [number, number],
    usePrevCam: boolean,
  ): void {
    const aspect = w / Math.max(1, h)
    relEyeScratch[0] = view.eye[0] - anchor[0]
    relEyeScratch[1] = view.eye[1] - anchor[1]
    relEyeScratch[2] = view.eye[2] - anchor[2]
    ;(gpuCamScratch as { forward: readonly [number, number, number] }).forward = view.forward
    ;(gpuCamScratch as { right: readonly [number, number, number] }).right = view.right
    ;(gpuCamScratch as { up: readonly [number, number, number] }).up = view.up
    ;(gpuCamScratch as { tanHalf: number }).tanHalf = view.tanHalf

    const vp = viewProjection(gpuCamScratch, aspect, NEAR, FAR)
    let prevVp: Float32Array
    if (usePrevCam) {
      prevRelEyeScratch[0] = prevCamEye[0] - anchor[0]
      prevRelEyeScratch[1] = prevCamEye[1] - anchor[1]
      prevRelEyeScratch[2] = prevCamEye[2] - anchor[2]
      prevGpuCamScratch.tanHalf = prevCamTanHalf
      prevVp = viewProjection(prevGpuCamScratch, prevCamAspect, NEAR, FAR)
    } else {
      prevVp = vp
    }
    writeFrustumPlanesFromCamera(frustumScratch, 0, gpuCamScratch, aspect, NEAR, FAR)

    // eyeTanHalf, rightAspect, upHasPrevCam, forwardHasPrevHiZ
    frameUF32[0] = relEyeScratch[0]; frameUF32[1] = relEyeScratch[1]; frameUF32[2] = relEyeScratch[2]; frameUF32[3] = view.tanHalf
    frameUF32[4] = view.right[0]; frameUF32[5] = view.right[1]; frameUF32[6] = view.right[2]; frameUF32[7] = aspect
    frameUF32[8] = view.up[0]; frameUF32[9] = view.up[1]; frameUF32[10] = view.up[2]; frameUF32[11] = usePrevCam ? 1 : 0
    frameUF32[12] = view.forward[0]; frameUF32[13] = view.forward[1]; frameUF32[14] = view.forward[2]; frameUF32[15] = hizSnap ? 1 : 0
    // resTiles
    frameUU32[16] = w >>> 0
    frameUU32[17] = h >>> 0
    frameUU32[18] = curTilesX >>> 0
    frameUU32[19] = curTilesY >>> 0
    // countsPass
    frameUU32[20] = activeCount >>> 0
    frameUU32[21] = 0
    frameUU32[22] = (hizSnap ? hizSnap.width : 0) >>> 0
    frameUU32[23] = (hizSnap ? hizSnap.height : 0) >>> 0
    // hizJitter
    frameUF32[24] = hizSnap ? hizSnap.maxMip : 0
    frameUF32[25] = jitterPx[0]
    frameUF32[26] = jitterPx[1]
    frameUF32[27] = NEAR
    // viewProj (16 floats: 28..43)
    frameUF32.set(vp, 28)
    // prevViewProj (16 floats: 44..59)
    frameUF32.set(prevVp, 44)
    // frustum (24 floats: 60..83)
    frameUF32.set(frustumScratch, 60)

    device.queue.writeBuffer(frameUBuf1, 0, frameURaw, 0, FRAME_U_BYTES)
  }

  function getCullBg(passIndex: 0 | 1, hizView: GPUTextureView): GPUBindGroup {
    const cache = cullGroups[passIndex]
    let group = cache.get(hizView)
    if (!group) {
      group = device.createBindGroup({
        label: passIndex ? 'dynamic-sbv-cull2-bg' : 'dynamic-sbv-cull1-bg',
        layout: cullBgl,
        entries: [
          { binding: 0, resource: { buffer: passIndex ? frameUBuf2 : frameUBuf1 } },
          { binding: 1, resource: { buffer: descBuf } },
          { binding: 2, resource: { buffer: metaBuf } },
          { binding: 3, resource: { buffer: cullStateBuf } },
          { binding: 4, resource: { buffer: passIndex ? binIndirect2 : binIndirect1 } },
          { binding: 5, resource: hizView },
        ],
      })
      cache.set(hizView, group)
    }
    return group
  }

  function getTraceBg0(passIndex: 0 | 1, poolBuffer: GPUBuffer): GPUBindGroup {
    if (cachedTracePool !== poolBuffer || !traceBg0Pass1 || !traceBg0Pass2) {
      cachedTracePool = poolBuffer
      traceBg0Pass1 = device.createBindGroup({
        label: 'dynamic-sbv-trace-bg0-p1',
        layout: traceBgl0,
        entries: [
          { binding: 0, resource: { buffer: frameUBuf1 } },
          { binding: 1, resource: { buffer: poolBuffer } },
          { binding: 2, resource: { buffer: descBuf } },
          { binding: 3, resource: { buffer: metaBuf } },
          { binding: 4, resource: { buffer: tileBinsBuf! } },
          { binding: 5, resource: { buffer: activeTilesBuf! } },
          { binding: 6, resource: { buffer: cullStateBuf } },
        ],
      })
      traceBg0Pass2 = device.createBindGroup({
        label: 'dynamic-sbv-trace-bg0-p2',
        layout: traceBgl0,
        entries: [
          { binding: 0, resource: { buffer: frameUBuf2 } },
          { binding: 1, resource: { buffer: poolBuffer } },
          { binding: 2, resource: { buffer: descBuf } },
          { binding: 3, resource: { buffer: metaBuf } },
          { binding: 4, resource: { buffer: tileBinsBuf! } },
          { binding: 5, resource: { buffer: activeTilesBuf! } },
          { binding: 6, resource: { buffer: cullStateBuf } },
        ],
      })
    }
    return passIndex === 0 ? traceBg0Pass1 : traceBg0Pass2
  }

  // The actual target views are set synchronously immediately before encoding.
  const color: GPURenderPassColorAttachment = { view: hiz.dummyView, loadOp: 'load', storeOp: 'store' }
  const velocity: GPURenderPassColorAttachment = { ...color }
  const depth: GPURenderPassDepthStencilAttachment = { view: hiz.dummyView, depthLoadOp: 'load', depthStoreOp: 'store' }
  function traceDescriptors(colorAttachments: GPURenderPassColorAttachment[]): GPURenderPassDescriptor[] {
    return [1, 2].map(i => ({ label: `dynamic-sbv-trace-pass${i}`, colorAttachments, depthStencilAttachment: depth }))
  }
  const traceColor = traceDescriptors([color])
  const traceVelocity = traceDescriptors([color, velocity])

  function getTraceBg1(opts: DynamicSbvRenderOptions): GPUBindGroup {
    const k = cachedTrace1Key
    if (!k || !cachedTrace1Bg
      || k.g !== opts.globalsBuffer
      || k.l !== opts.looksBuffer
      || k.s !== opts.sunMapView
      || k.ll !== opts.localLightsBuffer) {
      cachedTrace1Key = {
        g: opts.globalsBuffer,
        l: opts.looksBuffer,
        s: opts.sunMapView,
        ll: opts.localLightsBuffer,
      }
      cachedTrace1Bg = device.createBindGroup({
        label: 'dynamic-sbv-trace-bg1',
        layout: traceBgl1,
        entries: [
          { binding: 0, resource: { buffer: opts.globalsBuffer } },
          { binding: 1, resource: { buffer: opts.looksBuffer } },
          { binding: 2, resource: opts.sunMapView },
          { binding: 3, resource: { buffer: opts.localLightsBuffer } },
        ],
      })
    }
    return cachedTrace1Bg
  }

  return {
    warm,
    get ready() {
      return !destroyed && Boolean(cullPass1Pipe && cullPass2Pipe && binPipe && sunPipe && tracePipes.size > 0)
    },
    get count() {
      return activeCount
    },
    get hasActiveSunOverlays() {
      for (let i = 0; i < SBV_SUN_CACHE_SLOTS; i++) {
        if (sunCacheSlots[i].active) return true
      }
      return false
    },
    setVolumes(volumes) {
      const n = Math.min(volumes.length, DYNAMIC_SBV_MAX_ACTIVE)
      for (let i = 0; i < n; i++) {
        const v = volumes[i]
        packDynamicSbvDesc(v, descU32, descF32, descI32, i)
        posF64[i * 3 + 0] = v.posMetres[0]
        posF64[i * 3 + 1] = v.posMetres[1]
        posF64[i * 3 + 2] = v.posMetres[2]
      }
      if (!n) resetTemporal()
      activeCount = n
      boundsDirty = true
      descsDirty = true
    },
    setRawDescriptors(words, count, options) {
      const maxFromWords = Math.floor(words.length / DYNAMIC_SBV_DESC_WORDS)
      const n = Math.min(count ?? maxFromWords, maxFromWords, DYNAMIC_SBV_MAX_ACTIVE)
      if (n > 0) {
        const wordCount = n * DYNAMIC_SBV_DESC_WORDS
        if (words.length === wordCount) descU32.set(words)
        else for (let i = 0; i < wordCount; i++) descU32[i] = words[i]
        const sidecar = options?.positionsF64
        const origin = options?.originMetres
        if (sidecar && sidecar.length >= n * 3) {
          for (let i = 0; i < n; i++) {
            posF64[i * 3 + 0] = sidecar[i * 3 + 0]
            posF64[i * 3 + 1] = sidecar[i * 3 + 1]
            posF64[i * 3 + 2] = sidecar[i * 3 + 2]
          }
        } else if (origin) {
          const ox = origin[0], oy = origin[1], oz = origin[2]
          for (let i = 0; i < n; i++) {
            const o = i * DYNAMIC_SBV_DESC_WORDS
            posF64[i * 3 + 0] = ox + descF32[o + SBV_WORD_POS_X]
            posF64[i * 3 + 1] = oy + descF32[o + SBV_WORD_POS_Y]
            posF64[i * 3 + 2] = oz + descF32[o + SBV_WORD_POS_Z]
          }
        } else {
          for (let i = 0; i < n; i++) {
            const o = i * DYNAMIC_SBV_DESC_WORDS
            posF64[i * 3 + 0] = descF32[o + SBV_WORD_POS_X]
            posF64[i * 3 + 1] = descF32[o + SBV_WORD_POS_Y]
            posF64[i * 3 + 2] = descF32[o + SBV_WORD_POS_Z]
          }
        }
      } else resetTemporal()
      activeCount = n
      boundsDirty = true
      descsDirty = true
    },
    clear() {
      activeCount = 0
      lastShadowCasterCount = 0
      lastSunTiles = 0
      descsDirty = false
      boundsDirty = true
      resetTemporal()
    },
    noteEmptyFrame: resetTemporal,
    setPoolPressure(committedBytes, capacityBytes, isConstrained) {
      if (isConstrained !== undefined) constrained = isConstrained
      poolUsageRatio = capacityBytes > 0 ? Math.max(0, Math.min(1, committedBytes / capacityBytes)) : 0
    },
    shadowCasterBounds() {
      if (!boundsDirty) return shadowBoundsList
      boundsDirty = false
      shadowBoundsList.length = 0
      for (let i = 0; i < activeCount; i++) {
        const dOff = i * DYNAMIC_SBV_DESC_WORDS
        const poolRoot = descU32[dOff + SBV_WORD_POOL_ROOT]
        const flags = unpackFlags(descU32[dOff + SBV_WORD_FLAGS_LOD])
        if (poolRoot === 0 || (flags & DYNAMIC_SBV_FLAGS.ACTIVE) === 0 || (flags & DYNAMIC_SBV_FLAGS.CAST_SHADOW) === 0) {
          continue
        }
        const box = shadowBoundsPool[shadowBoundsList.length]
        readBounds(i, box)
        shadowBoundsList.push(box)
      }
      return shadowBoundsList
    },
    render(encoder, to, view, opts) {
      const preserve = Boolean(opts.preserveHistory)
      if (destroyed) return false
      if (activeCount <= 0) {
        if (!preserve) resetTemporal()
        return false
      }
      if (!cullPass1Pipe || !cullPass2Pipe || !binPipe) {
        void warm().catch(() => {})
        return false
      }
      const w = Math.max(1, to.size[0])
      const h = Math.max(1, to.size[1])
      const fmt = opts.format ?? to.format ?? defaultFormat
      const writeVel = Boolean(opts.velocityView)
      const tracePipe = tracePipes.get(tracePipeKey(fmt, writeVel))
      if (!tracePipe) {
        void ensureTracePipeline(fmt, writeVel).catch(() => {})
        return false
      }

      ensureTileBuffers(w, h)
      flushDescs()

      const reset = preserve || Boolean(opts.resetHistory) || w !== prevRenderW || h !== prevRenderH
      if (!preserve) {
        if (reset) resetTemporal()
        frameSeq++
      }

      const usage = opts.poolUsageRatio ?? poolUsageRatio
      rebuildMeta(metaF32, metaU32, opts.anchor, view.eye, usage, !preserve, reset)
      device.queue.writeBuffer(metaBuf, 0, metaRaw, 0, activeCount * META_BYTES)

      const hizOn = !preserve && opts.hizEnabled !== false
      const jitterPx = opts.jitterPx ?? noJitter
      const prevSnap = hizOn && hasPrevHiZ ? hiz.current() : null
      const usePrevHiZ = Boolean(prevSnap)

      writeFrameUniform(view, opts.anchor, w, h, prevSnap, jitterPx, !preserve && hasPrevCam)
      // Reset GPU counters & indirect buffers for Pass 1 inside the command encoder.
      encoder.copyBufferToBuffer(resetZero32, 0, cullStateBuf, 0, 32)
      encoder.copyBufferToBuffer(resetZero32, 0, binIndirect1, 0, 12)
      encoder.copyBufferToBuffer(resetDraw4, 0, drawIndirect1, 0, 16)
      // Keep diagnostic counts accurate even on frames without recovery.
      encoder.copyBufferToBuffer(resetDraw4, 0, drawIndirect2, 0, 16)

      const cullWg = Math.ceil(activeCount / 64)
      const traceBg1 = getTraceBg1(opts)

      // Reuse both attachment lists across draws and both passes.
      color.view = to.color
      if (opts.velocityView) velocity.view = opts.velocityView
      depth.view = to.depth
      const trace = writeVel ? traceVelocity : traceColor

      // ── Pass 1: Frustum + Previous-Frame Hi-Z Cull -> 8x8 Screen-Tile Bin -> Indirect Tile-Quad Raytrace ──
      {
        const pass = encoder.beginComputePass({ label: 'dynamic-sbv-cull-pass1' })
        pass.setPipeline(cullPass1Pipe)
        pass.setBindGroup(0, getCullBg(0, usePrevHiZ && prevSnap ? prevSnap.view : hiz.dummyView))
        pass.dispatchWorkgroups(cullWg, 1, 1)
        pass.end()
      }
      {
        const pass = encoder.beginComputePass({ label: 'dynamic-sbv-bin-pass1' })
        pass.setPipeline(binPipe)
        pass.setBindGroup(0, binBg1!)
        pass.dispatchWorkgroupsIndirect(binIndirect1, 0)
        pass.end()
      }
      {
        const pass = encoder.beginRenderPass(trace[0])
        pass.setViewport(0, 0, w, h, 0, 1)
        pass.setScissorRect(0, 0, w, h)
        pass.setPipeline(tracePipe)
        pass.setBindGroup(0, getTraceBg0(0, opts.poolBuffer))
        pass.setBindGroup(1, traceBg1)
        pass.drawIndirect(drawIndirect1, 0)
        pass.end()
      }

      // ── Build Current-Frame Reversed-Z Hi-Z Pyramid from updated `to.depth` & Run Pass 2 Disocclusion Recovery ──
      const curSnap = hizOn ? hiz.build(encoder, to.depth, w, h) : null
      if (!preserve) hasPrevHiZ = curSnap !== null
      if (usePrevHiZ && curSnap) {
        // Both passes use the same camera. Only the pass index and pyramid change.
        frameUU32[21] = 1
        frameUU32[22] = curSnap.width
        frameUU32[23] = curSnap.height
        frameUF32[24] = curSnap.maxMip
        device.queue.writeBuffer(frameUBuf2, 0, frameURaw, 0, FRAME_U_BYTES)
        // Reset activeVisibleCount (word 3 = byte offset 12) and binIndirect2 while preserving pass1 counters.
        encoder.copyBufferToBuffer(resetZero32, 0, cullStateBuf, 12, 4)
        encoder.copyBufferToBuffer(resetZero32, 0, binIndirect2, 0, 12)

        {
          const pass = encoder.beginComputePass({ label: 'dynamic-sbv-cull-pass2' })
          pass.setPipeline(cullPass2Pipe)
          pass.setBindGroup(0, getCullBg(1, curSnap.view))
          pass.dispatchWorkgroups(cullWg, 1, 1)
          pass.end()
        }
        {
          const pass = encoder.beginComputePass({ label: 'dynamic-sbv-bin-pass2' })
          pass.setPipeline(binPipe)
          pass.setBindGroup(0, binBg2!)
          pass.dispatchWorkgroupsIndirect(binIndirect2, 0)
          pass.end()
        }
        {
          const pass = encoder.beginRenderPass(trace[1])
          pass.setViewport(0, 0, w, h, 0, 1)
          pass.setScissorRect(0, 0, w, h)
          pass.setPipeline(tracePipe)
          pass.setBindGroup(0, getTraceBg0(1, opts.poolBuffer))
          pass.setBindGroup(1, traceBg1)
          pass.drawIndirect(drawIndirect2, 0)
          pass.end()
        }
      }

      // Advance camera temporal history (skipped for auxiliary camera views).
      if (!preserve) {
        prevCamEye[0] = view.eye[0]; prevCamEye[1] = view.eye[1]; prevCamEye[2] = view.eye[2]
        prevCamFwd[0] = view.forward[0]; prevCamFwd[1] = view.forward[1]; prevCamFwd[2] = view.forward[2]
        prevCamRight[0] = view.right[0]; prevCamRight[1] = view.right[1]; prevCamRight[2] = view.right[2]
        prevCamUp[0] = view.up[0]; prevCamUp[1] = view.up[1]; prevCamUp[2] = view.up[2]
        prevCamTanHalf = view.tanHalf
        prevCamAspect = w / Math.max(1, h)
        prevRenderW = w
        prevRenderH = h
        hasPrevCam = true
      }
      return true
    },
    castSunShadows(encoder, sunMaps, opts) {
      if (destroyed) {
        lastSunTiles = 0
        return 0
      }

      let shadowCasters = 0
      let desiredTiles = emptyTiles
      if (activeCount > 0) {
        if (!sunPipe) {
          void warm().catch(() => {})
        } else {
          flushDescs()
          const usage = opts.poolUsageRatio ?? poolUsageRatio
          shadowCasters = rebuildMeta(sunMetaF32, sunMetaU32, opts.anchor, opts.eye, usage, false, false)
          if (shadowCasters > 0) {
            desiredTiles = opts.tiles ?? sunMaps.dynamicTilesFor(this.shadowCasterBounds(), SBV_SUN_MAX_TILES)
          }
        }
      }
      lastShadowCasterCount = shadowCasters
      const tileCount = Math.min(desiredTiles.length, SBV_SUN_MAX_TILES)
      assignedCacheLayers.fill(-1, 0, tileCount)
      let unchanged = sameCasters(shadowCasters, sunMaps, opts)

      // Step A: Reconcile previously overlaid tiles against clean static backups.
      // Any tile no longer overlapped (or when all casters vanish) is restored directly from clean static depth;
      // any tile freshly redrawn by static `sun-compute.ts` refreshes its clean static backup.
      for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
        const entry = sunCacheSlots[s]
        if (!entry.active || entry.sunMaps !== sunMaps) continue
        if (entry.tradeEpoch !== sunMaps.tradeEpoch) {
          // Portal world-swap (`sunMaps.trade()`) occurred: drop cache entry without restoring stale world pixels.
          entry.active = false
          entry.sunMaps = null
          continue
        }
        const curGen = sunMaps.tileStaticGen(entry.level, entry.slotX, entry.slotY, entry.tx, entry.ty)
        if (curGen === 0) {
          entry.active = false
          entry.sunMaps = null
          continue
        }
        let matchIdx = -1
        for (let i = 0; i < tileCount; i++) {
          const t = desiredTiles[i]
          if (t.level === entry.level && t.slotX === entry.slotX && t.slotY === entry.slotY && t.tx === entry.tx && t.ty === entry.ty) {
            matchIdx = i
            break
          }
        }
        if (matchIdx >= 0) {
          if (curGen !== entry.staticGen) {
            unchanged = false
            encoder.copyTextureToTexture(
              { texture: sunMaps.texture, origin: [entry.slotX * SUN_TILE, entry.slotY * SUN_TILE, entry.level] },
              { texture: sunScratchTex, origin: [0, 0, s] },
              [SUN_TILE, SUN_TILE, 1],
            )
            entry.staticGen = curGen
          }
          assignedCacheLayers[matchIdx] = s
        } else {
          releaseSlot(encoder, s)
        }
      }

      if (tileCount <= 0 || shadowCasters <= 0 || !sunPipe) {
        lastSunTiles = 0
        return 0
      }

      // Step B: Snapshot clean static depth for newly overlapped tiles into free cache layers.
      for (let i = 0; i < tileCount; i++) {
        if (assignedCacheLayers[i] >= 0) continue
        unchanged = false
        let freeSlot = -1
        for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
          if (!sunCacheSlots[s].active) { freeSlot = s; break }
        }
        if (freeSlot < 0) {
          for (let s = 0; s < SBV_SUN_CACHE_SLOTS; s++) {
            if (sunCacheSlots[s].sunMaps !== sunMaps) { freeSlot = s; break }
          }
        }
        // At most 16 of the 32 layers belong to this map after reconciliation.
        if (freeSlot < 0) throw new Error('Dynamic SBV sun cache exhausted')
        if (sunCacheSlots[freeSlot].active) releaseSlot(encoder, freeSlot)
        const tile = desiredTiles[i]
        const curGen = sunMaps.tileStaticGen(tile.level, tile.slotX, tile.slotY, tile.tx, tile.ty)
        encoder.copyTextureToTexture(
          { texture: sunMaps.texture, origin: [tile.slotX * SUN_TILE, tile.slotY * SUN_TILE, tile.level] },
          { texture: sunScratchTex, origin: [0, 0, freeSlot] },
          [SUN_TILE, SUN_TILE, 1],
        )
        const entry = sunCacheSlots[freeSlot]
        entry.active = true
        entry.sunMaps = sunMaps
        entry.tradeEpoch = sunMaps.tradeEpoch
        entry.level = tile.level
        entry.slotX = tile.slotX
        entry.slotY = tile.slotY
        entry.tx = tile.tx
        entry.ty = tile.ty
        entry.staticGen = curGen
        assignedCacheLayers[i] = freeSlot
      }

      if (unchanged) {
        lastSunTiles = 0
        return 0
      }
      lastCasterCount = shadowCasters
      lastFineSun = Boolean(opts.fineSun)
      lastSunAnchor.set(opts.anchor)

      // Compute exact sun-axis span covering every active shadow caster regardless of up-sun or down-sun distance.
      const sx = sunMaps.s[0], sy = sunMaps.s[1], sz = sunMaps.s[2]
      const eyeRelX = opts.eye[0] - opts.anchor[0]
      const eyeRelY = opts.eye[1] - opts.anchor[1]
      const eyeRelZ = opts.eye[2] - opts.anchor[2]
      const eyeSunDot = eyeRelX * sx + eyeRelY * sy + eyeRelZ * sz
      let sMax = -Infinity
      let sMin = Infinity
      for (let i = 0; i < shadowCasters; i++) {
        const idx = sunCasterIndices[i]
        const mOff = idx * META_FLOATS
        lastCasterLods[i] = sunMetaU32[mOff + 15]
        for (let k = 0; k < 3; k++) lastCasterPositions[i * 3 + k] = posF64[idx * 3 + k]
        for (let k = 0; k < DYNAMIC_SBV_DESC_WORDS; k++) {
          lastCasterWords[i * DYNAMIC_SBV_DESC_WORDS + k] = descU32[idx * DYNAMIC_SBV_DESC_WORDS + k]
        }
        const cx = sunMetaF32[mOff + 20]
        const cy = sunMetaF32[mOff + 21]
        const cz = sunMetaF32[mOff + 22]
        const r = sunMetaF32[mOff + 23]
        const sCenter = cx * sx + cy * sy + cz * sz
        if (sCenter + r > sMax) sMax = sCenter + r
        if (sCenter - r < sMin) sMin = sCenter - r
      }
      const startS = sMax + 64
      const rayStart = startS - eyeSunDot
      const raySpan = Math.max(128, (startS - sMin) + 64)

      device.queue.writeBuffer(sunMetaBuf, 0, sunMetaRaw, 0, activeCount * META_BYTES)
      device.queue.writeBuffer(sunCasterIdxBuf, 0, sunCasterIndices.buffer, 0, shadowCasters * 4)

      sunUF32[0] = sx; sunUF32[1] = sy; sunUF32[2] = sz; sunUF32[3] = opts.sunFar
      sunUF32[4] = sunMaps.u[0]; sunUF32[5] = sunMaps.u[1]; sunUF32[6] = sunMaps.u[2]; sunUF32[7] = shadowCasters
      sunUF32[8] = sunMaps.v[0]; sunUF32[9] = sunMaps.v[1]; sunUF32[10] = sunMaps.v[2]; sunUF32[11] = eyeSunDot
      sunUF32[12] = rayStart; sunUF32[13] = raySpan; sunUF32[14] = tileCount; sunUF32[15] = 0

      const fineMask = opts.fineSun ? 1 : 0
      for (let i = 0; i < tileCount; i++) {
        const tile = desiredTiles[i]
        const corner = sunMaps.corner(tile, opts.anchor)
        const o = 16 + i * 8
        sunUF32[o + 0] = corner[0]
        sunUF32[o + 1] = corner[1]
        sunUF32[o + 2] = 1 << tile.level
        sunUU32[o + 3] = tile.level >>> 0
        sunUU32[o + 4] = tile.slotX >>> 0
        sunUU32[o + 5] = tile.slotY >>> 0
        sunUU32[o + 6] = fineMask
        sunUU32[o + 7] = assignedCacheLayers[i] >>> 0
      }
      device.queue.writeBuffer(sunUBuf, 0, sunURaw, 0, 64 + tileCount * 32)

      if (cachedSunPool !== opts.poolBuffer || cachedSunOut !== sunMaps.all || !cachedSunBg) {
        cachedSunPool = opts.poolBuffer
        cachedSunOut = sunMaps.all
        cachedSunBg = device.createBindGroup({
          label: 'dynamic-sbv-sun-bg',
          layout: sunBgl,
          entries: [
            { binding: 0, resource: { buffer: sunUBuf } },
            { binding: 1, resource: { buffer: opts.poolBuffer } },
            { binding: 2, resource: { buffer: descBuf } },
            { binding: 3, resource: { buffer: sunMetaBuf } },
            { binding: 4, resource: { buffer: sunCasterIdxBuf } },
            { binding: 5, resource: sunScratchView },
            { binding: 6, resource: sunMaps.all },
          ],
        })
      }

      const pass = encoder.beginComputePass({ label: 'dynamic-sbv-sun-overlay' })
      pass.setPipeline(sunPipe)
      pass.setBindGroup(0, cachedSunBg)
      pass.dispatchWorkgroups(SUN_TILE / 8, SUN_TILE / 8, tileCount)
      pass.end()

      sunMaps.recordDynamicShadowTiles(desiredTiles.length === tileCount ? desiredTiles : desiredTiles.slice(0, tileCount))
      lastSunTiles = tileCount
      return tileCount
    },
    async readCullTelemetry() {
      const readSize = CULL_STATE_BYTES + 32
      const readBuf = device.createBuffer({
        label: 'dynamic-sbv-cull-read',
        size: readSize,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(cullStateBuf, 0, readBuf, 0, CULL_STATE_BYTES)
      enc.copyBufferToBuffer(drawIndirect1, 0, readBuf, CULL_STATE_BYTES, 16)
      enc.copyBufferToBuffer(drawIndirect2, 0, readBuf, CULL_STATE_BYTES + 16, 16)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const words = new Uint32Array(readBuf.getMappedRange()).slice()
      readBuf.unmap()
      readBuf.destroy()

      const indOff = CULL_STATE_BYTES >>> 2
      const statusOff = CULL_HEADER_WORDS
      const rectsOff = CULL_HEADER_WORDS + DYNAMIC_SBV_MAX_ACTIVE * 2
      return {
        pass1Visible: words[0],
        pass1Occluded: words[1],
        pass2Visible: words[2],
        activeTilesPass1: words[indOff + 1],
        activeTilesPass2: words[indOff + 5],
        statuses: words.slice(statusOff, statusOff + activeCount),
        tileRects: words.slice(rectsOff, rectsOff + activeCount * 4),
      }
    },
    async readTileBins() {
      if (!tileBinsBuf || curTilesX <= 0 || curTilesY <= 0) {
        return { tilesX: 0, tilesY: 0, words: new Uint32Array(0) }
      }
      const byteLen = curTilesX * curTilesY * SBV_TILE_STRIDE * 4
      const readBuf = device.createBuffer({
        label: 'dynamic-sbv-bins-read',
        size: byteLen,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(tileBinsBuf, 0, readBuf, 0, byteLen)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const words = new Uint32Array(readBuf.getMappedRange()).slice()
      readBuf.unmap()
      readBuf.destroy()
      return { tilesX: curTilesX, tilesY: curTilesY, words }
    },
    stats() {
      return {
        activeCount,
        shadowCasterCount: lastShadowCasterCount,
        pressureLevel: lastPressureLevel,
        poolUsageRatio,
        demotedCount: lastDemotedCount,
        maxEffectiveLod: lastMaxEffectiveLod,
        constrained,
        tilesX: curTilesX,
        tilesY: curTilesY,
        lastSunTiles,
        hasPrevHiZ,
        ready: !destroyed && Boolean(cullPass1Pipe && cullPass2Pipe && binPipe && sunPipe && tracePipes.size > 0),
        destroyed,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      activeCount = 0
      boundsDirty = true
      resetTemporal()
      for (let i = 0; i < SBV_SUN_CACHE_SLOTS; i++) {
        sunCacheSlots[i].active = false
        sunCacheSlots[i].sunMaps = null
      }
      tracePipes.clear()
      const safe = (fn: () => void) => { try { fn() } catch { /* already destroyed or device lost */ } }
      safe(() => hiz.destroy())
      for (const buf of [
        descBuf, metaBuf, sunMetaBuf, frameUBuf1, frameUBuf2, cullStateBuf,
        binIndirect1, binIndirect2, drawIndirect1, drawIndirect2,
        resetZero32, resetDraw4, sunUBuf, sunCasterIdxBuf, tileBinsBuf, activeTilesBuf,
      ]) {
        if (buf) safe(() => buf.destroy())
      }
      safe(() => sunScratchTex.destroy())
      tileBinsBuf = null
      activeTilesBuf = null
      binBg1 = null
      binBg2 = null
      traceBg0Pass1 = null
      traceBg0Pass2 = null
      cachedSunBg = null
      cullGroups.length = 0
      cachedTrace1Bg = null
    },
  }
}
