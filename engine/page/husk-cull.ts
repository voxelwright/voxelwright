// GPU-driven frustum + Reversed-Z Hi-Z occlusion culling, mega vertex/frame/index slabs,
// and storage-buffer material table for HSK1 street vehicles (`engine/page/husk-street.ts`, #1495).
//
// Baseline WebGPU only (no bindless descriptor indexing, no required subgroups):
// - All loaded HSK1 models consolidate their vertex (36 B/vert), tangent-frame (36 B/vert), and
//   index (4 B/idx) buffers into one growable `HuskMegaSlabs` set via GPU `copyBufferToBuffer`,
//   rebased with zero CPU index rewriting via `DrawIndexedIndirectArgs.{firstIndex, baseVertex}`.
// - Glass tints and material multipliers live in one storage-buffer material table (`huskMaterials`),
//   letting all glass indirect draws share one bind group across all models and tints.
// - Two compute passes (`cs_cull_husk` -> `cs_finalize_husk_indirect`) perform 6-plane frustum +
//   conservative Reversed-Z Hi-Z occlusion culling per car and write 20-byte `DrawIndexedIndirectArgs`
//   directly for `pass.drawIndexedIndirect(...)`.

import { HIZ_OCCLUSION_WGSL, type HiZSnapshot } from './hiz-cull.ts'
import { createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'

/** Floats per `HuskMaterialRec` in the storage-buffer material table (32 B). */
export const HUSK_MAT_WORDS = 8

/** Floats/u32s per `HuskCullInstance` (64 B). */
export const HUSK_CULL_INST_WORDS = 16

/** U32s per `HuskBatchMeta` (16 B). */
export const HUSK_BATCH_META_WORDS = 4

/** U32s per `HuskDrawTemplate` (32 B). */
export const HUSK_DRAW_TEMPLATE_WORDS = 8

/** Uniform buffer size for `HuskCullFrameU` (192 B: mat4 + 6*vec4 + 2*vec4u). */
export const HUSK_CULL_FRAME_BYTES = 192

/** Vertex and frame stride in bytes (matching `husk-view.ts` `VERTEX_FLOATS * 4 = 36`). */
export const HUSK_VERTEX_STRIDE = 36
export const HUSK_FRAME_STRIDE = 36
export const HUSK_INDEX_STRIDE = 4

/**
 * WGSL compute shaders for HSK1 street car culling (`cs_cull_husk`) and indirect draw argument
 * generation (`cs_finalize_husk_indirect`).
 */
export const HUSK_CULL_WGSL = /* wgsl */ `
struct HuskCullFrameU {
  vp: mat4x4f,
  frustumPlanes: array<vec4f, 6>,
  // x: hizW, y: hizH, z: maxMip, w: instanceCount
  hizParams: vec4u,
  // x: batchCount, y: drawCount, z: hizEnabled, w: unused
  counts: vec4u,
}

struct HuskCullInstance {
  // xyz: anchor-relative world bounding sphere centre, w: radius
  centerRadius: vec4f,
  // xyz: anchor-relative world AABB min
  aabbMin: vec4f,
  // xyz: anchor-relative world AABB max
  aabbMax: vec4f,
  // x: carIdx in megaCars, y: batchId, z: flags, w: pad
  info: vec4u,
}

struct HuskBatchMeta {
  baseSlot: u32,
  maxCount: u32,
  pad0: u32,
  pad1: u32,
}

struct HuskDrawTemplate {
  indexCount: u32,
  firstIndex: u32,
  baseVertex: i32,
  batchId: u32,
  firstInstanceBase: u32,
  matIdx: u32,
  pad0: u32,
  pad1: u32,
}

struct DrawIndexedIndirectArgs {
  indexCount: u32,
  instanceCount: u32,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
}

@group(0) @binding(0) var<uniform> frameU: HuskCullFrameU;
@group(0) @binding(1) var<storage, read> instances: array<HuskCullInstance>;
@group(0) @binding(2) var<storage, read> batches: array<HuskBatchMeta>;
@group(0) @binding(3) var<storage, read> templates: array<HuskDrawTemplate>;
@group(0) @binding(4) var<storage, read_write> batchCounts: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> visibleCarIds: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> indirectDraws: array<DrawIndexedIndirectArgs>;
@group(0) @binding(7) var hizTex: texture_2d<f32>;

${HIZ_OCCLUSION_WGSL}

@compute @workgroup_size(64, 1, 1)
fn cs_cull_husk(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= frameU.hizParams.w) {
    return;
  }
  let inst = instances[idx];
  let bMin = inst.aabbMin.xyz;
  let bMax = inst.aabbMax.xyz;

  if (!hizTestFrustum6(inst.centerRadius.xyz, inst.centerRadius.w, bMin, bMax, frameU.frustumPlanes)) {
    return;
  }

  if (frameU.counts.z != 0u) {
    let hizSize = vec2u(frameU.hizParams.x, frameU.hizParams.y);
    if (!hizTestAabbVisible(bMin, bMax, frameU.vp, hizSize, frameU.hizParams.z, hizTex)) {
      return;
    }
  }

  let batchId = inst.info.y;
  let batch = batches[batchId];
  let localSlot = atomicAdd(&batchCounts[batchId], 1u);
  if (localSlot < batch.maxCount) {
    visibleCarIds[batch.baseSlot + localSlot] = vec2u(inst.info.x, 0u);
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_finalize_husk_indirect(@builtin(global_invocation_id) gid: vec3u) {
  let drawIdx = gid.x;
  if (drawIdx >= frameU.counts.y) {
    return;
  }
  let tmpl = templates[drawIdx];
  let batch = batches[tmpl.batchId];
  let count = min(atomicLoad(&batchCounts[tmpl.batchId]), batch.maxCount);
  if (tmpl.matIdx != 0u) {
    for (var k = 0u; k < count; k++) {
      let carIdx = visibleCarIds[batch.baseSlot + k].x;
      visibleCarIds[tmpl.firstInstanceBase + k] = vec2u(carIdx, tmpl.matIdx);
    }
  }
  indirectDraws[drawIdx] = DrawIndexedIndirectArgs(
    tmpl.indexCount,
    count,
    tmpl.firstIndex,
    tmpl.baseVertex,
    0u,
  );
}
`

export interface HuskMegaAlloc {
  baseVertex: number
  vertexCount: number
  firstIndex: number
  indexCount: number
  syncedLevelMask: number
}

export interface HuskMegaSlabs {
  readonly vertex: GPUBuffer | null
  readonly frame: GPUBuffer | null
  readonly index: GPUBuffer | null
  readonly bytes: number
  /** Ensures model `key` has a reserved mega-slab slice and copies any newly-ready level ranges on `encoder`. */
  syncModel(
    encoder: GPUCommandEncoder,
    key: string,
    srcVertex: GPUBuffer,
    srcFrame: GPUBuffer,
    srcIndex: GPUBuffer,
    levelRanges: readonly { level: number; baseVertex: number; vertexCount: number; firstIndex: number; indexCount: number }[],
    readyLevelMask: number,
  ): HuskMegaAlloc | null
  /** Lets go of a model's ranges, for the next model to use. */
  releaseModel(key: string): void
  /** Destroys all mega-slab GPU buffers. */
  destroy(): void
}

/**
 * The first gap of `need` units between ranges sorted by where they start, or the end of the last one. Models come and go
 * in play (husk-residency.ts), so a range let go must be used again or the slabs grow with every load.
 */
export function firstGap(ranges: readonly { at: number; count: number }[], need: number): number {
  let at = 0
  for (const r of ranges) {
    if (r.at - at >= need) return at
    at = Math.max(at, r.at + r.count)
  }
  return at
}

function nextPow2(v: number, minVal: number): number {
  let n = minVal
  while (n < v) n <<= 1
  return n
}

/**
 * Consolidated growable vertex, tangent-frame, and index mega-slabs shared across all loaded HSK1 models.
 * Copies geometry purely GPU-to-GPU (`copyBufferToBuffer`) as levels finish streaming, rebasing draws via
 * `DrawIndexedIndirectArgs.{firstIndex, baseVertex}` with zero CPU index rewriting.
 */
export function createHuskMegaSlabs(device: GPUDevice): HuskMegaSlabs {
  const copySrc = GPUBufferUsage.COPY_SRC ?? 0
  let vertexBuf: GPUBuffer | null = null
  let frameBuf: GPUBuffer | null = null
  let indexBuf: GPUBuffer | null = null
  let vertexCap = 0
  let indexCap = 0
  const allocs = new Map<string, HuskMegaAlloc>()
  let destroyed = false

  // Where the last range in use ends: what a grown buffer has to take over.
  const vertexEnd = () => { let n = 0; for (const a of allocs.values()) n = Math.max(n, a.baseVertex + a.vertexCount); return n }
  const indexEnd = () => { let n = 0; for (const a of allocs.values()) n = Math.max(n, a.firstIndex + a.indexCount); return n }

  function deferDestroy(buf: GPUBuffer | null) {
    if (!buf) return
    void device.queue.onSubmittedWorkDone().then(() => buf.destroy(), () => buf.destroy())
  }

  function ensureCapacity(encoder: GPUCommandEncoder, needVerts: number, needIndices: number) {
    if (needVerts > vertexCap || !vertexBuf || !frameBuf) {
      const used = vertexEnd()
      const nextVerts = nextPow2(Math.max(1, needVerts), 16_384)
      const nextV = device.createBuffer({
        label: 'husk-mega-vertex',
        size: nextVerts * HUSK_VERTEX_STRIDE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | copySrc,
      })
      const nextF = device.createBuffer({
        label: 'husk-mega-frame',
        size: nextVerts * HUSK_FRAME_STRIDE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | copySrc,
      })
      if (vertexBuf && used > 0) {
        encoder.copyBufferToBuffer(vertexBuf, 0, nextV, 0, used * HUSK_VERTEX_STRIDE)
      }
      if (frameBuf && used > 0) {
        encoder.copyBufferToBuffer(frameBuf, 0, nextF, 0, used * HUSK_FRAME_STRIDE)
      }
      deferDestroy(vertexBuf)
      deferDestroy(frameBuf)
      vertexBuf = nextV
      frameBuf = nextF
      vertexCap = nextVerts
    }
    if (needIndices > indexCap || !indexBuf) {
      const used = indexEnd()
      const nextIdxCount = nextPow2(Math.max(1, needIndices), 32_768)
      const nextI = device.createBuffer({
        label: 'husk-mega-index',
        size: nextIdxCount * HUSK_INDEX_STRIDE,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | copySrc,
      })
      if (indexBuf && used > 0) {
        encoder.copyBufferToBuffer(indexBuf, 0, nextI, 0, used * HUSK_INDEX_STRIDE)
      }
      deferDestroy(indexBuf)
      indexBuf = nextI
      indexCap = nextIdxCount
    }
  }

  return {
    get vertex() { return vertexBuf },
    get frame() { return frameBuf },
    get index() { return indexBuf },
    get bytes() { return (vertexBuf?.size ?? 0) + (frameBuf?.size ?? 0) + (indexBuf?.size ?? 0) },
    syncModel(encoder, key, srcVertex, srcFrame, srcIndex, levelRanges, readyLevelMask) {
      if (destroyed || !levelRanges.length) return null
      let alloc = allocs.get(key)
      if (!alloc) {
        let totalV = 0
        let totalI = 0
        for (let i = 0; i < levelRanges.length; i++) {
          const lr = levelRanges[i]
          totalV = Math.max(totalV, lr.baseVertex + lr.vertexCount)
          totalI = Math.max(totalI, lr.firstIndex + lr.indexCount)
        }
        if (totalV <= 0 || totalI <= 0) return null
        const held = [...allocs.values()]
        const baseVertex = firstGap(held.map((a) => ({ at: a.baseVertex, count: a.vertexCount })).sort((a, b) => a.at - b.at), totalV)
        const firstIndex = firstGap(held.map((a) => ({ at: a.firstIndex, count: a.indexCount })).sort((a, b) => a.at - b.at), totalI)
        ensureCapacity(encoder, baseVertex + totalV, firstIndex + totalI)
        alloc = {
          baseVertex,
          vertexCount: totalV,
          firstIndex,
          indexCount: totalI,
          syncedLevelMask: 0,
        }
        allocs.set(key, alloc)
      }
      const missing = readyLevelMask & ~alloc.syncedLevelMask
      if (missing !== 0 && vertexBuf && frameBuf && indexBuf) {
        for (let i = 0; i < levelRanges.length; i++) {
          const lr = levelRanges[i]
          const bit = 1 << lr.level
          if ((missing & bit) === 0) continue
          let copiedAll = true
          if (lr.vertexCount > 0) {
            const vByteSrc = lr.baseVertex * HUSK_VERTEX_STRIDE
            const vByteDst = (alloc.baseVertex + lr.baseVertex) * HUSK_VERTEX_STRIDE
            const vBytes = lr.vertexCount * HUSK_VERTEX_STRIDE
            if (vByteSrc + vBytes <= srcVertex.size && vByteSrc + vBytes <= srcFrame.size) {
              encoder.copyBufferToBuffer(srcVertex, vByteSrc, vertexBuf, vByteDst, vBytes)
              encoder.copyBufferToBuffer(srcFrame, vByteSrc, frameBuf, vByteDst, vBytes)
            } else {
              copiedAll = false
            }
          }
          if (lr.indexCount > 0) {
            const iByteSrc = lr.firstIndex * HUSK_INDEX_STRIDE
            const iByteDst = (alloc.firstIndex + lr.firstIndex) * HUSK_INDEX_STRIDE
            const iBytes = lr.indexCount * HUSK_INDEX_STRIDE
            if (iByteSrc + iBytes <= srcIndex.size) {
              encoder.copyBufferToBuffer(srcIndex, iByteSrc, indexBuf, iByteDst, iBytes)
            } else {
              copiedAll = false
            }
          }
          if (copiedAll) alloc.syncedLevelMask |= bit
        }
      }
      return alloc
    },
    releaseModel(key) { allocs.delete(key) },
    destroy() {
      if (destroyed) return
      destroyed = true
      vertexBuf?.destroy(); vertexBuf = null
      frameBuf?.destroy(); frameBuf = null
      indexBuf?.destroy(); indexBuf = null
      vertexCap = 0; indexCap = 0
      allocs.clear()
    },
  }
}

export interface HuskIndirectCuller {
  /** Resolves once async compute pipelines finish compiling. */
  warm(): Promise<void>
  readonly ready: boolean
  /** Non-null if async compute pipeline creation failed. */
  readonly error: string | null
  /** Output `DrawIndexedIndirectArgs` buffer (20 bytes per scheduled draw template). */
  readonly indirectBuffer: GPUBuffer | null
  /** Output `visibleCarIds: array<vec2u>(carIdx, matIdx)` bound at `@group(0) @binding(12)`. */
  readonly visibleCarIdsBuffer: GPUBuffer | null
  /** Bound slice byte size for dynamic-offset `@group(0) @binding(12)` (`<= visibleCarIdsBuffer.size - maxDynamicOffset`). */
  readonly visibleSliceBytes: number
  /** Storage-buffer material table (`array<HuskMaterialRec>`) bound at `@group(0) @binding(13)`. */
  readonly materialsBuffer: GPUBuffer | null
  /** Incremented whenever `visibleCarIdsBuffer` or `materialsBuffer` is recreated (for bind-group cache invalidation). */
  readonly bufferVersion: number
  /** Uploads per-frame culling inputs and material table before `dispatch`. */
  upload(
    vp: Float32Array,
    frustumPlanes: Float32Array,
    instances: Float32Array,
    instanceCount: number,
    batches: Uint32Array,
    batchCount: number,
    templates: Uint32Array,
    drawCount: number,
    totalVisibleSlots: number,
    maxSliceSlots: number,
    materials: Float32Array,
    materialCount: number,
    hiz: HiZSnapshot | null,
  ): void
  /** Dispatches `cs_cull_husk` followed by `cs_finalize_husk_indirect` on `encoder`. */
  dispatch(encoder: GPUCommandEncoder, hiz: HiZSnapshot | null): boolean
  destroy(): void
}

/**
 * Extracts 6 normalized Gribb-Hartmann frustum planes (pointing inward, `dot(n, p) + d >= 0` inside)
 * from a column-major reversed-Z WebGPU `viewProj` matrix (NDC z in [0, 1]).
 */
export function extractHuskFrustumPlanes(out: Float32Array, m: Float32Array): void {
  // Row helpers for column-major mat4 `m`: row r = [m[r], m[4+r], m[8+r], m[12+r]]
  const setPlane = (idx: number, a: number, b: number, c: number, d: number) => {
    const len = Math.hypot(a, b, c)
    const inv = len > 1e-8 ? 1 / len : 0
    const o = idx * 4
    out[o] = a * inv
    out[o + 1] = b * inv
    out[o + 2] = c * inv
    out[o + 3] = d * inv
  }
  // Left: row3 + row0
  setPlane(0, m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12])
  // Right: row3 - row0
  setPlane(1, m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12])
  // Bottom: row3 + row1
  setPlane(2, m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13])
  // Top: row3 - row1
  setPlane(3, m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13])
  // Near (reversed-Z: clip.z <= clip.w -> row3 - row2 >= 0)
  setPlane(4, m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14])
  // Far (reversed-Z infinite far: clip.z >= 0 -> row2 >= 0)
  setPlane(5, m[2], m[6], m[10], m[14])
}

/**
 * Creates the async-compiled GPU compute culler for HSK1 street vehicles.
 * Returns a safe inert culler on Node mock devices that lack compute pipeline methods.
 */
export function createHuskIndirectCuller(device: GPUDevice, eager = true): HuskIndirectCuller {
  const supportsCompute =
    typeof device.createComputePipelineAsync === 'function' ||
    typeof device.createComputePipeline === 'function'
  const computeStage = typeof GPUShaderStage !== 'undefined' ? (GPUShaderStage.COMPUTE ?? 4) : 4
  const indirectUsage = typeof GPUBufferUsage !== 'undefined' ? (GPUBufferUsage.INDIRECT ?? 0) : 0

  let destroyed = false
  let cullPipe: GPUComputePipeline | null = null
  let finalizePipe: GPUComputePipeline | null = null
  let warmError: string | null = null
  let bgl: GPUBindGroupLayout | null = null
  let warmPromise: Promise<void> | null = null

  let frameBuf: GPUBuffer | null = null
  let instBuf: GPUBuffer | null = null
  let batchBuf: GPUBuffer | null = null
  let tmplBuf: GPUBuffer | null = null
  let countBuf: GPUBuffer | null = null
  let visBuf: GPUBuffer | null = null
  let indirectBuf: GPUBuffer | null = null
  let matBuf: GPUBuffer | null = null
  let dummyHizTex: GPUTexture | null = null
  let dummyHizView: GPUTextureView | null = null

  let instCap = 0
  let batchCap = 0
  let drawCap = 0
  let visCap = 0
  let visSliceBytes = 256
  let matCap = 0
  let bufferVersion = 0

  let cachedBg: GPUBindGroup | null = null
  let cachedBgVersion = -1
  let cachedHizView: GPUTextureView | null = null
  let cachedHizVersion = -1

  let pendingInstances = 0
  let pendingBatches = 0
  let pendingDraws = 0

  const frameF32 = new Float32Array(HUSK_CULL_FRAME_BYTES / 4)
  const frameU32 = new Uint32Array(frameF32.buffer)
  let zeroCounts = new Uint32Array(64)

  function deferDestroy(buf: GPUBuffer | null) {
    if (!buf) return
    void device.queue.onSubmittedWorkDone().then(() => buf.destroy(), () => buf.destroy())
  }

  function initStatic() {
    if (!supportsCompute || frameBuf) return
    bgl = device.createBindGroupLayout({
      label: 'husk-cull-bgl',
      entries: [
        { binding: 0, visibility: computeStage, buffer: { type: 'uniform' } },
        { binding: 1, visibility: computeStage, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: computeStage, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: computeStage, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: computeStage, buffer: { type: 'storage' } },
        { binding: 5, visibility: computeStage, buffer: { type: 'storage' } },
        { binding: 6, visibility: computeStage, buffer: { type: 'storage' } },
        { binding: 7, visibility: computeStage, texture: { sampleType: 'unfilterable-float' } },
      ],
    })
    frameBuf = device.createBuffer({
      label: 'husk-cull-frame-u',
      size: HUSK_CULL_FRAME_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    dummyHizTex = device.createTexture({
      label: 'husk-cull-dummy-hiz',
      size: [1, 1],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    device.queue.writeTexture({ texture: dummyHizTex }, new Float32Array([0]), { bytesPerRow: 4 }, [1, 1])
    dummyHizView = dummyHizTex.createView()
  }

  function warm(): Promise<void> {
    if (destroyed || !supportsCompute) return Promise.resolve()
    if (warmPromise) return warmPromise
    initStatic()
    const mod = device.createShaderModule({ label: 'husk-cull-wgsl', code: HUSK_CULL_WGSL })
    const layout = device.createPipelineLayout({ label: 'husk-cull-pl', bindGroupLayouts: [bgl!] })
    if (typeof device.createComputePipelineAsync === 'function') {
      warmPromise = Promise.all([
        createComputePipelineAsync(device, { label: 'husk-cull-pipe', layout, compute: { module: mod, entryPoint: 'cs_cull_husk' } }, { warmPhase: 'first5m' }),
        createComputePipelineAsync(device, { label: 'husk-finalize-pipe', layout, compute: { module: mod, entryPoint: 'cs_finalize_husk_indirect' } }, { warmPhase: 'first5m' }),
      ]).then(([p0, p1]) => {
        if (destroyed) return
        cullPipe = p0
        finalizePipe = p1
      }, (err: unknown) => {
        warmError = err instanceof Error ? err.message : String(err)
        throw err instanceof Error ? err : new Error(warmError)
      })
    } else {
      try {
        cullPipe = createComputePipeline(device, { label: 'husk-cull-pipe', layout, compute: { module: mod, entryPoint: 'cs_cull_husk' } }, { warmPhase: 'first5m', allowSync: true })
        finalizePipe = createComputePipeline(device, { label: 'husk-finalize-pipe', layout, compute: { module: mod, entryPoint: 'cs_finalize_husk_indirect' } }, { warmPhase: 'first5m', allowSync: true })
        warmPromise = Promise.resolve()
      } catch (err: unknown) {
        warmError = err instanceof Error ? err.message : String(err)
        warmPromise = Promise.reject(err instanceof Error ? err : new Error(warmError))
      }
    }
    return warmPromise
  }

  function ensureBuffers(instanceCount: number, batchCount: number, drawCount: number, visSlots: number, sliceSlots: number, matCount: number) {
    let rebind = false
    let pubChanged = false
    const nextSliceBytes = Math.max(256, sliceSlots * 8)
    if (nextSliceBytes > visSliceBytes) {
      visSliceBytes = nextSliceBytes
      pubChanged = true
    }
    // Always reserve at least `visSliceBytes / 8` tail slots beyond `visSlots` so `dynamicOffset + visSliceBytes <= visBuf.size`
    // holds even when an earlier frame grew `visSliceBytes` larger than this frame's `sliceSlots`.
    const needVisSlots = visSlots + (visSliceBytes >>> 3)
    if (!instBuf || instanceCount > instCap) {
      deferDestroy(instBuf)
      instCap = nextPow2(Math.max(1, instanceCount), 64)
      instBuf = device.createBuffer({
        label: 'husk-cull-instances',
        size: instCap * HUSK_CULL_INST_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      rebind = true
    }
    if (!batchBuf || !countBuf || batchCount > batchCap) {
      deferDestroy(batchBuf)
      deferDestroy(countBuf)
      batchCap = nextPow2(Math.max(1, batchCount), 32)
      batchBuf = device.createBuffer({
        label: 'husk-cull-batches',
        size: batchCap * HUSK_BATCH_META_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      countBuf = device.createBuffer({
        label: 'husk-cull-counts',
        size: batchCap * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      if (zeroCounts.length < batchCap) zeroCounts = new Uint32Array(batchCap)
      rebind = true
    }
    if (!tmplBuf || !indirectBuf || drawCount > drawCap) {
      deferDestroy(tmplBuf)
      deferDestroy(indirectBuf)
      drawCap = nextPow2(Math.max(1, drawCount), 32)
      tmplBuf = device.createBuffer({
        label: 'husk-cull-templates',
        size: drawCap * HUSK_DRAW_TEMPLATE_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      indirectBuf = device.createBuffer({
        label: 'husk-indirect-draws',
        size: drawCap * 20,
        usage: GPUBufferUsage.STORAGE | indirectUsage | GPUBufferUsage.COPY_DST | (GPUBufferUsage.COPY_SRC ?? 0),
      })
      rebind = true
    }
    if (!visBuf || needVisSlots > visCap) {
      deferDestroy(visBuf)
      visCap = nextPow2(Math.max(1, needVisSlots), 128)
      visBuf = device.createBuffer({
        label: 'husk-visible-car-ids',
        size: visCap * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      rebind = true
      pubChanged = true
    }
    if (!matBuf || matCount > matCap) {
      deferDestroy(matBuf)
      matCap = nextPow2(Math.max(1, matCount), 16)
      matBuf = device.createBuffer({
        label: 'husk-materials-table',
        size: matCap * HUSK_MAT_WORDS * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      pubChanged = true
    }
    if (rebind) cachedBg = null
    if (pubChanged) bufferVersion++
  }

  // Trigger async pipeline compilation immediately so warm-up overlaps model streaming.
  // Attach a no-op rejection handler only to this eager kick; `await culler.warm()` still rejects and `culler.error` records the failure.
  if (eager && supportsCompute) void warm().catch(() => {})

  return {
    warm,
    get ready() { return !destroyed && cullPipe !== null && finalizePipe !== null },
    get error() { return warmError },
    get indirectBuffer() { return indirectBuf },
    get visibleCarIdsBuffer() { return visBuf },
    get visibleSliceBytes() { return visSliceBytes },
    get materialsBuffer() { return matBuf },
    get bufferVersion() { return bufferVersion },
    upload(vp, frustumPlanes, instances, instanceCount, batches, batchCount, templates, drawCount, totalVisibleSlots, maxSliceSlots, materials, materialCount, hiz) {
      if (destroyed || !supportsCompute) return
      initStatic()
      ensureBuffers(instanceCount, batchCount, drawCount, totalVisibleSlots, maxSliceSlots, materialCount)
      frameF32.set(vp, 0)
      frameF32.set(frustumPlanes, 16)
      frameU32[40] = hiz ? hiz.width : 1
      frameU32[41] = hiz ? hiz.height : 1
      frameU32[42] = hiz ? hiz.maxMip : 0
      frameU32[43] = instanceCount >>> 0
      frameU32[44] = batchCount >>> 0
      frameU32[45] = drawCount >>> 0
      frameU32[46] = hiz ? 1 : 0
      frameU32[47] = 0

      device.queue.writeBuffer(frameBuf!, 0, frameF32)
      if (instanceCount > 0) {
        device.queue.writeBuffer(instBuf!, 0, instances.buffer, instances.byteOffset, instanceCount * HUSK_CULL_INST_WORDS * 4)
      }
      if (batchCount > 0) {
        device.queue.writeBuffer(batchBuf!, 0, batches.buffer, batches.byteOffset, batchCount * HUSK_BATCH_META_WORDS * 4)
        device.queue.writeBuffer(countBuf!, 0, zeroCounts.buffer, 0, batchCount * 4)
      }
      if (drawCount > 0) {
        device.queue.writeBuffer(tmplBuf!, 0, templates.buffer, templates.byteOffset, drawCount * HUSK_DRAW_TEMPLATE_WORDS * 4)
      }
      if (materialCount > 0) {
        device.queue.writeBuffer(matBuf!, 0, materials.buffer, materials.byteOffset, materialCount * HUSK_MAT_WORDS * 4)
      }
      pendingInstances = instanceCount
      pendingBatches = batchCount
      pendingDraws = drawCount
    },
    dispatch(encoder, hiz) {
      if (destroyed || !cullPipe || !finalizePipe || !bgl || !frameBuf || !instBuf || !batchBuf || !tmplBuf || !countBuf || !visBuf || !indirectBuf || !dummyHizView) {
        return false
      }
      if (pendingDraws <= 0 || pendingBatches <= 0) return false
      const hizView = hiz ? hiz.view : dummyHizView
      const hizVer = hiz ? hiz.version : -1
      if (!cachedBg || cachedBgVersion !== bufferVersion || cachedHizView !== hizView || cachedHizVersion !== hizVer) {
        cachedBg = device.createBindGroup({
          label: 'husk-cull-bg',
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: frameBuf } },
            { binding: 1, resource: { buffer: instBuf } },
            { binding: 2, resource: { buffer: batchBuf } },
            { binding: 3, resource: { buffer: tmplBuf } },
            { binding: 4, resource: { buffer: countBuf } },
            { binding: 5, resource: { buffer: visBuf } },
            { binding: 6, resource: { buffer: indirectBuf } },
            { binding: 7, resource: hizView },
          ],
        })
        cachedBgVersion = bufferVersion
        cachedHizView = hizView
        cachedHizVersion = hizVer
      }

      if (pendingInstances > 0) {
        const p0 = encoder.beginComputePass({ label: 'husk-gpu-cull' })
        p0.setPipeline(cullPipe)
        p0.setBindGroup(0, cachedBg)
        p0.dispatchWorkgroups(Math.ceil(pendingInstances / 64))
        p0.end()
      }

      const p1 = encoder.beginComputePass({ label: 'husk-gpu-finalize-indirect' })
      p1.setPipeline(finalizePipe)
      p1.setBindGroup(0, cachedBg)
      p1.dispatchWorkgroups(Math.ceil(pendingDraws / 64))
      p1.end()
      return true
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      frameBuf?.destroy(); frameBuf = null
      instBuf?.destroy(); instBuf = null
      batchBuf?.destroy(); batchBuf = null
      tmplBuf?.destroy(); tmplBuf = null
      countBuf?.destroy(); countBuf = null
      visBuf?.destroy(); visBuf = null
      indirectBuf?.destroy(); indirectBuf = null
      matBuf?.destroy(); matBuf = null
      dummyHizTex?.destroy(); dummyHizTex = null; dummyHizView = null
      cachedBg = null
      cullPipe = null
      finalizePipe = null
      bgl = null
    },
  }
}
