// Per-device WeakMap-cached bind group layouts, shader modules, and pipelines for Dynamic SBV (#1776, #1878, #1883).
import { DEPTH } from '../probe/gpu.ts'
import { DYNAMIC_SBV_MAX_ACTIVE } from './dynamic-sbv-desc.ts'
import {
  DYNAMIC_SBV_BIN_WGSL,
  DYNAMIC_SBV_CULL_WGSL,
  DYNAMIC_SBV_SUN_WGSL,
  DYNAMIC_SBV_TRACE_WGSL,
} from './dynamic-sbv-wgsl.ts'
import { warmHizPipelines } from './hiz-cull.ts'
import { VELOCITY_FORMAT } from './march/config.ts'
import {
  createComputePipelineAsync,
  createRenderPipelineAsync,
} from './pipeline-registry.ts'

export const SBV_TILE_SIZE = 8
export const SBV_TILE_STRIDE = 16
export const SBV_SUN_MAX_TILES = 16
export const SBV_SUN_CACHE_SLOTS = 32

export const FRAME_U_BYTES = 336
export const META_FLOATS = 32
export const META_BYTES = META_FLOATS * 4 // 128 B per SBV
export const CULL_HEADER_WORDS = 8
export const CULL_STATE_BYTES = (
  CULL_HEADER_WORDS
  + DYNAMIC_SBV_MAX_ACTIVE // status
  + DYNAMIC_SBV_MAX_ACTIVE // visibleIdx
  + DYNAMIC_SBV_MAX_ACTIVE * 4 // tileRects
  + DYNAMIC_SBV_MAX_ACTIVE * 4 // depthRange
) * 4
export const SUN_U_BYTES = 64 + SBV_SUN_MAX_TILES * 32 // 576 B

export interface SbvLayouts {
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

export interface SbvComputePipelines {
  readonly cull1: GPUComputePipeline
  readonly cull2: GPUComputePipeline
  readonly bin: GPUComputePipeline
  readonly sun: GPUComputePipeline
}

/**
 * Everything the renderer's pipelines are made against, once a device (#1878). The loader's pipelines-only warmup
 * (`warmDynamicSbvPipelines`) and every renderer share it, so a phone compiles the pipelines behind the loader without
 * allocating the renderer's buffers, sun scratch texture or Hi-Z pyramids.
 */
const sbvLayoutMemo = new WeakMap<GPUDevice, SbvLayouts>()
const sbvComputeMemo = new WeakMap<GPUDevice, Map<string, Promise<SbvComputePipelines>>>()
const sbvTraceMemo = new WeakMap<GPUDevice, Map<string, Promise<GPURenderPipeline>>>()

export function sbvLayoutsFor(device: GPUDevice): SbvLayouts {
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

export function sbvComputePipelinesFor(device: GPUDevice): Promise<SbvComputePipelines> {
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

export function sbvTracePipelineFor(device: GPUDevice, fmt: GPUTextureFormat, vel: boolean): Promise<GPURenderPipeline> {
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
