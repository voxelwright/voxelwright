// GPU-driven compute frustum + Reversed-Z Hi-Z occlusion culling, visible-face compaction,
// and storage-buffer data layouts for `pieces.ts` (#1495).
//
// Baseline WebGPU only (no bindless descriptor indexing, no required subgroups):
//   - `PieceFrameU`: shared per-frame camera/sun/VP/frustum/Hi-Z uniform (336 B).
//   - `PieceRec`: per-piece transform, temporal pose, material/detail/crack state, bounds, and mega-slab face span (368 B).
//   - `cs_cull_pieces`: 1 thread per mega-slab piece -> 6-plane frustum (sphere + tight AABB) + angular-size cull
//     + conservative Reversed-Z Hi-Z occlusion test -> populates solid & glass `VisiblePieceSpan` lists and atomic
//     `DrawIndirectArgs` / `DispatchIndirectArgs`.
//   - `cs_expand_piece_faces`: `dispatchWorkgroupsIndirect` (1 workgroup per surviving piece) expands surviving spans
//     into flat `visibleFaces: array<vec2u>(faceIdxInMegaSlab, pieceIdx)` so `pieces.record()` and `pieces.recordGlass()`
//     render ALL standard/debris/shared mega-slab pieces in ONE `pass.drawIndirect()` call per pass.

import { HIZ_OCCLUSION_WGSL, type HiZSnapshot } from './hiz-cull.ts'
import { createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'

/** Float32 words in `PieceFrameU` (336 bytes, 16-byte aligned). */
export const PIECE_FRAME_WORDS = 84
export const PIECE_FRAME_BYTES = PIECE_FRAME_WORDS * 4

/** Float32 words in `PieceRec` (368 bytes, 16-byte aligned). */
export const PIECE_REC_WORDS = 92
export const PIECE_REC_BYTES = PIECE_REC_WORDS * 4

/** `PieceRec` float offsets (matching WGSL `PieceRec` struct). */
export const PREC_POS_CELL = 0
export const PREC_COM_BRAKE = 4
export const PREC_C0_REV = 8
export const PREC_C1_HEAD = 12
export const PREC_C2_AXIS = 16
export const PREC_CELLS_GHOST = 20
export const PREC_MID_FRONT = 24
export const PREC_SMOOTH_DETAIL = 28
export const PREC_LAMP_MASK = 32
export const PREC_TEX_OFF_CHAR = 36
export const PREC_DETAIL_SPAN = 40
export const PREC_CRACKS = 44
export const PREC_PREV_POS_HAS = 60
export const PREC_PREV_C0 = 64
export const PREC_PREV_C1 = 68
export const PREC_PREV_C2 = 72
export const PREC_CENTER_RADIUS = 76
export const PREC_AABB_MIN = 80
export const PREC_AABB_MAX = 84
export const PREC_FACE_SPAN = 88

/** Bit flags in `PieceRec.faceSpan.w`. */
export const PREC_FLAG_OPAQUE_GLASS = 1
export const PREC_FLAG_SKIP_ANG_CULL = 2

/** Shared WGSL structs for `PieceFrameU` and `PieceRec` (used by both compute culler and indirect render shader). */
export const PIECE_INDIRECT_STRUCTS_WGSL = /* wgsl */ `
struct PieceFrameU {
  eyeTanHalf: vec4f,
  rightAspect: vec4f,
  upMirrors: vec4f,
  forwardHasPrevCam: vec4f,
  sunPad: vec4f,
  jitterDebug: vec4f,
  hizDims: vec4u,
  vp: mat4x4f,
  prevViewProj: mat4x4f,
  frustumPlanes: array<vec4f, 6>,
}

struct PieceRec {
  posCell: vec4f,
  comLampBrake: vec4f,
  c0LampRev: vec4f,
  c1LampHead: vec4f,
  c2LampAxis: vec4f,
  cellsGhost: vec4i,
  midFront: vec4f,
  smoothDetail: vec4f,
  lampMask: vec4f,
  texOffChar: vec4f,
  detailSpan: vec4f,
  cracks: array<vec4f, 4>,
  prevPosHas: vec4f,
  prevC0: vec4f,
  prevC1: vec4f,
  prevC2: vec4f,
  centerRadius: vec4f,
  aabbMin: vec4f,
  aabbMax: vec4f,
  faceSpan: vec4u,
}
`

/** WGSL compute shader for 6-plane frustum + angular-size + Reversed-Z Hi-Z occlusion culling of mega-slab pieces. */
export const PIECE_CULL_WGSL = /* wgsl */ `
${PIECE_INDIRECT_STRUCTS_WGSL}
${HIZ_OCCLUSION_WGSL}

struct VisiblePieceSpan {
  pieceIdx: u32,
  firstFace: u32,
  outBase: u32,
  faceCount: u32,
}

struct DrawIndirectArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
}

struct DispatchIndirectArgs {
  x: atomic<u32>,
  y: u32,
  z: u32,
  pad: u32,
}

@group(0) @binding(0) var<uniform> frame: PieceFrameU;
@group(0) @binding(1) var<storage, read> pieceRecs: array<PieceRec>;
@group(0) @binding(2) var hizTex: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> solidDrawArgs: DrawIndirectArgs;
@group(0) @binding(4) var<storage, read_write> solidExpandArgs: DispatchIndirectArgs;
@group(0) @binding(5) var<storage, read_write> solidSpans: array<VisiblePieceSpan>;
@group(0) @binding(6) var<storage, read_write> glassDrawArgs: DrawIndirectArgs;
@group(0) @binding(7) var<storage, read_write> glassExpandArgs: DispatchIndirectArgs;
@group(0) @binding(8) var<storage, read_write> glassSpans: array<VisiblePieceSpan>;

@compute @workgroup_size(64, 1, 1)
fn cs_cull_pieces(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= frame.hizDims.w) {
    return;
  }
  let pr = pieceRecs[idx];
  let rad = pr.centerRadius.w;
  if (rad < 0.0) {
    return;
  }
  if (!hizTestFrustum6(pr.centerRadius.xyz, rad, pr.aabbMin.xyz, pr.aabbMax.xyz, frame.frustumPlanes)) {
    return;
  }

  let skipAng = (pr.faceSpan.w & 2u) != 0u;
  if (!skipAng) {
    let depthAlong = dot(pr.centerRadius.xyz - frame.eyeTanHalf.xyz, frame.forwardHasPrevCam.xyz);
    if (depthAlong > rad) {
      let ang = rad / (depthAlong * frame.eyeTanHalf.w);
      let totalFaces = pr.faceSpan.y + pr.faceSpan.z;
      if (ang < 0.004 || (pr.posCell.w < 0.9 && totalFaces > 2000u && ang < 0.012)) {
        return;
      }
    }
  }

  if (frame.jitterDebug.w > 0.5) {
    if (!hizTestAabbVisible(pr.aabbMin.xyz, pr.aabbMax.xyz, frame.vp, frame.hizDims.xy, frame.hizDims.z, hizTex)) {
      return;
    }
  }

  let opaqueGlass = (pr.faceSpan.w & 1u) != 0u;
  let solidEmit = select(pr.faceSpan.y, pr.faceSpan.y + pr.faceSpan.z, opaqueGlass);
  let glassEmit = select(pr.faceSpan.z, 0u, opaqueGlass);

  if (solidEmit > 0u) {
    let spanSlot = atomicAdd(&solidExpandArgs.x, 1u);
    if (spanSlot < arrayLength(&solidSpans)) {
      let outBase = atomicAdd(&solidDrawArgs.instanceCount, solidEmit);
      solidSpans[spanSlot] = VisiblePieceSpan(idx, pr.faceSpan.x, outBase, solidEmit);
    }
  }
  if (glassEmit > 0u) {
    let spanSlot = atomicAdd(&glassExpandArgs.x, 1u);
    if (spanSlot < arrayLength(&glassSpans)) {
      let outBase = atomicAdd(&glassDrawArgs.instanceCount, glassEmit);
      glassSpans[spanSlot] = VisiblePieceSpan(idx, pr.faceSpan.x + pr.faceSpan.y, outBase, glassEmit);
    }
  }
}
`

/** WGSL compute shader expanding surviving `VisiblePieceSpan` ranges into flat `vec2u(faceIdx, pieceIdx)` indirect instances. */
export const PIECE_EXPAND_WGSL = /* wgsl */ `
struct VisiblePieceSpan {
  pieceIdx: u32,
  firstFace: u32,
  outBase: u32,
  faceCount: u32,
}

@group(0) @binding(0) var<storage, read> spans: array<VisiblePieceSpan>;
@group(0) @binding(1) var<storage, read_write> visibleFaces: array<vec2u>;

@compute @workgroup_size(64, 1, 1)
fn cs_expand_piece_faces(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let spanIdx = wid.x;
  if (spanIdx >= arrayLength(&spans)) {
    return;
  }
  let span = spans[spanIdx];
  let maxOut = arrayLength(&visibleFaces);
  for (var i = lid.x; i < span.faceCount; i += 64u) {
    let dst = span.outBase + i;
    if (dst < maxOut) {
      visibleFaces[dst] = vec2u(span.firstFace + i, span.pieceIdx);
    }
  }
}
`

export interface PieceIndirectCuller {
  readonly ready: boolean
  readonly frameBuffer: GPUBuffer
  readonly pieceRecsBuffer: GPUBuffer
  readonly solidDrawArgsBuffer: GPUBuffer
  readonly glassDrawArgsBuffer: GPUBuffer
  readonly visibleSolidFacesBuffer: GPUBuffer
  readonly visibleGlassFacesBuffer: GPUBuffer
  /** Incremented whenever any storage buffer bound by render pipelines is reallocated. */
  readonly bufferVersion: number
  /** Pre-allocated CPU staging views for `PieceFrameU` (84 floats). */
  readonly frameF32: Float32Array<ArrayBuffer>
  readonly frameU32: Uint32Array<ArrayBuffer>
  /** Pre-allocated CPU staging views for `PieceRec[]` (grown on demand). */
  pieceRecsF32(): Float32Array<ArrayBuffer>
  pieceRecsI32(): Int32Array<ArrayBuffer>
  pieceRecsU32(): Uint32Array<ArrayBuffer>
  /** Ensures capacity for `pieceCount` pieces, `solidFaces` solid faces, and `glassFaces` glass faces. */
  ensureCapacity(pieceCount: number, solidFaces: number, glassFaces: number): void
  /** Uploads staged `PieceFrameU` and `pieceCount` `PieceRec` entries via `queue.writeBuffer`. */
  upload(pieceCount: number): void
  /** Resets indirect counters and dispatches frustum/Hi-Z cull + indirect face expansion on `encoder`. */
  dispatch(encoder: GPUCommandEncoder, pieceCount: number, hasGlassCandidates: boolean, hiz: HiZSnapshot | null): boolean
  /** Compiles async compute pipelines (already triggered on creation). */
  warm(): Promise<void>
  destroy(): void
}

/**
 * Creates the GPU-driven compute frustum + Hi-Z occlusion culler and visible-face expander for `pieces.ts`.
 * Keeps zero per-frame allocations and zero sync pipeline compiles.
 */
export function createPieceIndirectCuller(device: GPUDevice): PieceIndirectCuller {
  const deferDestroy = (buf: GPUBuffer) => {
    const done = device.queue.onSubmittedWorkDone?.()
    if (done) void done.then(() => { try { buf.destroy() } catch { /* ignore */ } }, () => { try { buf.destroy() } catch { /* ignore */ } })
    else { try { buf.destroy() } catch { /* ignore */ } }
  }

  const cullBgl = device.createBindGroupLayout({
    label: 'pieces-cull-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: PIECE_FRAME_BYTES } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 8, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const expandBgl = device.createBindGroupLayout({
    label: 'pieces-expand-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })

  const cullMod = device.createShaderModule({ label: 'pieces-cull-cs', code: PIECE_CULL_WGSL })
  const expandMod = device.createShaderModule({ label: 'pieces-expand-cs', code: PIECE_EXPAND_WGSL })
  const cullPl = device.createPipelineLayout({ label: 'pieces-cull-pl', bindGroupLayouts: [cullBgl] })
  const expandPl = device.createPipelineLayout({ label: 'pieces-expand-pl', bindGroupLayouts: [expandBgl] })

  let cullPipe: GPUComputePipeline | null = null
  let expandPipe: GPUComputePipeline | null = null
  let warmPromise: Promise<void> | null = null
  let dead = false

  const warm = (): Promise<void> => {
    if (cullPipe && expandPipe) return Promise.resolve()
    if (warmPromise) return warmPromise
    const mk = typeof device.createComputePipelineAsync === 'function'
      ? (d: GPUComputePipelineDescriptor) => createComputePipelineAsync(device, d, { warmPhase: 'first5m' })
      : typeof device.createComputePipeline === 'function'
        ? (d: GPUComputePipelineDescriptor) => Promise.resolve(createComputePipeline(device, d, { warmPhase: 'first5m', allowSync: true }))
        : null
    if (!mk) return Promise.resolve()
    let warmError: string | null = null
    warmPromise = Promise.all([
      mk({ label: 'pieces-cull-pipe', layout: cullPl, compute: { module: cullMod, entryPoint: 'cs_cull_pieces' } }),
      mk({ label: 'pieces-expand-pipe', layout: expandPl, compute: { module: expandMod, entryPoint: 'cs_expand_piece_faces' } }),
    ]).then(([cp, ep]) => {
      if (!dead) { cullPipe = cp; expandPipe = ep }
    }, (err: unknown) => {
      warmError = err instanceof Error ? err.message : String(err)
      throw err instanceof Error ? err : new Error(warmError)
    })
    return warmPromise
  }
  void warm().catch(() => {})

  // Fallback 1x1 zero r32float Hi-Z view when Hi-Z occlusion is inactive.
  const dummyHizTex = device.createTexture({
    label: 'pieces-dummy-hiz',
    size: [1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummyHizTex }, new Float32Array([0]), { bytesPerRow: 4 }, [1, 1])
  const dummyHizView = dummyHizTex.createView()

  const frameBuffer = device.createBuffer({
    label: 'pieces-indirect-frame',
    size: PIECE_FRAME_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const solidDrawArgsBuffer = device.createBuffer({
    label: 'pieces-solid-draw-indirect',
    size: 16,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const glassDrawArgsBuffer = device.createBuffer({
    label: 'pieces-glass-draw-indirect',
    size: 16,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const solidExpandArgsBuffer = device.createBuffer({
    label: 'pieces-solid-expand-indirect',
    size: 16,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const glassExpandArgsBuffer = device.createBuffer({
    label: 'pieces-glass-expand-indirect',
    size: 16,
    usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
  })
  const resetDrawBuf = device.createBuffer({
    label: 'pieces-reset-draw',
    size: 16,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  const resetDispatchBuf = device.createBuffer({
    label: 'pieces-reset-dispatch',
    size: 16,
    usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  })
  device.queue.writeBuffer(resetDrawBuf, 0, new Uint32Array([4, 0, 0, 0]))
  device.queue.writeBuffer(resetDispatchBuf, 0, new Uint32Array([0, 1, 1, 0]))

  let pieceCap = 256
  let solidFaceCap = 16_384
  let glassFaceCap = 4_096

  let pieceRecsBuffer = device.createBuffer({
    label: 'pieces-indirect-recs',
    size: pieceCap * PIECE_REC_BYTES,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  })
  let solidSpansBuffer = device.createBuffer({
    label: 'pieces-solid-spans',
    size: pieceCap * 16,
    usage: GPUBufferUsage.STORAGE,
  })
  let glassSpansBuffer = device.createBuffer({
    label: 'pieces-glass-spans',
    size: pieceCap * 16,
    usage: GPUBufferUsage.STORAGE,
  })
  let visibleSolidFacesBuffer = device.createBuffer({
    label: 'pieces-visible-solid-faces',
    size: solidFaceCap * 8,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })
  let visibleGlassFacesBuffer = device.createBuffer({
    label: 'pieces-visible-glass-faces',
    size: glassFaceCap * 8,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  })

  const frameAb = new ArrayBuffer(PIECE_FRAME_BYTES)
  const frameF32 = new Float32Array(frameAb)
  const frameU32 = new Uint32Array(frameAb)

  let recsAb = new ArrayBuffer(pieceCap * PIECE_REC_BYTES)
  let recsF32 = new Float32Array(recsAb)
  let recsI32 = new Int32Array(recsAb)
  let recsU32 = new Uint32Array(recsAb)

  let bufferVersion = 1
  let cachedCullBg: GPUBindGroup | null = null
  let cachedCullHizView: GPUTextureView | null = null
  let cachedCullVersion = -1
  let cachedSolidExpandBg: GPUBindGroup | null = null
  let cachedGlassExpandBg: GPUBindGroup | null = null
  let cachedExpandVersion = -1

  function ensureCapacity(pieceCount: number, solidFaces: number, glassFaces: number): void {
    let changed = false
    if (pieceCount > pieceCap) {
      let next = pieceCap
      while (next < pieceCount) next *= 2
      const oldRecs = pieceRecsBuffer
      const oldSolidSpans = solidSpansBuffer
      const oldGlassSpans = glassSpansBuffer
      pieceCap = next
      pieceRecsBuffer = device.createBuffer({
        label: 'pieces-indirect-recs',
        size: pieceCap * PIECE_REC_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      })
      solidSpansBuffer = device.createBuffer({
        label: 'pieces-solid-spans',
        size: pieceCap * 16,
        usage: GPUBufferUsage.STORAGE,
      })
      glassSpansBuffer = device.createBuffer({
        label: 'pieces-glass-spans',
        size: pieceCap * 16,
        usage: GPUBufferUsage.STORAGE,
      })
      const prevF32 = recsF32
      recsAb = new ArrayBuffer(pieceCap * PIECE_REC_BYTES)
      recsF32 = new Float32Array(recsAb)
      recsI32 = new Int32Array(recsAb)
      recsU32 = new Uint32Array(recsAb)
      recsF32.set(prevF32)
      deferDestroy(oldRecs)
      deferDestroy(oldSolidSpans)
      deferDestroy(oldGlassSpans)
      changed = true
    }
    if (solidFaces > solidFaceCap) {
      let next = solidFaceCap
      while (next < solidFaces) next *= 2
      const old = visibleSolidFacesBuffer
      solidFaceCap = next
      visibleSolidFacesBuffer = device.createBuffer({
        label: 'pieces-visible-solid-faces',
        size: solidFaceCap * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      })
      deferDestroy(old)
      changed = true
    }
    if (glassFaces > glassFaceCap) {
      let next = glassFaceCap
      while (next < glassFaces) next *= 2
      const old = visibleGlassFacesBuffer
      glassFaceCap = next
      visibleGlassFacesBuffer = device.createBuffer({
        label: 'pieces-visible-glass-faces',
        size: glassFaceCap * 8,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      })
      deferDestroy(old)
      changed = true
    }
    if (changed) bufferVersion++
  }

  function upload(pieceCount: number): void {
    device.queue.writeBuffer(frameBuffer, 0, frameU32)
    if (pieceCount > 0) {
      device.queue.writeBuffer(pieceRecsBuffer, 0, recsU32, 0, pieceCount * PIECE_REC_WORDS)
    }
  }

  function dispatch(
    encoder: GPUCommandEncoder,
    pieceCount: number,
    hasGlassCandidates: boolean,
    hiz: HiZSnapshot | null,
  ): boolean {
    if (dead || !cullPipe || !expandPipe) return false
    encoder.copyBufferToBuffer(resetDrawBuf, 0, solidDrawArgsBuffer, 0, 16)
    encoder.copyBufferToBuffer(resetDispatchBuf, 0, solidExpandArgsBuffer, 0, 16)
    if (hasGlassCandidates) {
      encoder.copyBufferToBuffer(resetDrawBuf, 0, glassDrawArgsBuffer, 0, 16)
      encoder.copyBufferToBuffer(resetDispatchBuf, 0, glassExpandArgsBuffer, 0, 16)
    }
    if (pieceCount <= 0) return true

    const hizView = hiz ? hiz.view : dummyHizView
    if (!cachedCullBg || cachedCullHizView !== hizView || cachedCullVersion !== bufferVersion) {
      cachedCullHizView = hizView
      cachedCullVersion = bufferVersion
      cachedCullBg = device.createBindGroup({
        label: 'pieces-cull-bg',
        layout: cullBgl,
        entries: [
          { binding: 0, resource: { buffer: frameBuffer } },
          { binding: 1, resource: { buffer: pieceRecsBuffer } },
          { binding: 2, resource: hizView },
          { binding: 3, resource: { buffer: solidDrawArgsBuffer } },
          { binding: 4, resource: { buffer: solidExpandArgsBuffer } },
          { binding: 5, resource: { buffer: solidSpansBuffer } },
          { binding: 6, resource: { buffer: glassDrawArgsBuffer } },
          { binding: 7, resource: { buffer: glassExpandArgsBuffer } },
          { binding: 8, resource: { buffer: glassSpansBuffer } },
        ],
      })
    }
    if (!cachedSolidExpandBg || !cachedGlassExpandBg || cachedExpandVersion !== bufferVersion) {
      cachedExpandVersion = bufferVersion
      cachedSolidExpandBg = device.createBindGroup({
        label: 'pieces-solid-expand-bg',
        layout: expandBgl,
        entries: [
          { binding: 0, resource: { buffer: solidSpansBuffer } },
          { binding: 1, resource: { buffer: visibleSolidFacesBuffer } },
        ],
      })
      cachedGlassExpandBg = device.createBindGroup({
        label: 'pieces-glass-expand-bg',
        layout: expandBgl,
        entries: [
          { binding: 0, resource: { buffer: glassSpansBuffer } },
          { binding: 1, resource: { buffer: visibleGlassFacesBuffer } },
        ],
      })
    }

    const cullPass = encoder.beginComputePass({ label: 'pieces-gpu-cull' })
    cullPass.setPipeline(cullPipe)
    cullPass.setBindGroup(0, cachedCullBg)
    cullPass.dispatchWorkgroups((pieceCount + 63) >>> 6, 1, 1)
    cullPass.end()

    const expandPass = encoder.beginComputePass({ label: 'pieces-gpu-expand' })
    expandPass.setPipeline(expandPipe)
    expandPass.setBindGroup(0, cachedSolidExpandBg)
    expandPass.dispatchWorkgroupsIndirect(solidExpandArgsBuffer, 0)
    if (hasGlassCandidates) {
      expandPass.setBindGroup(0, cachedGlassExpandBg)
      expandPass.dispatchWorkgroupsIndirect(glassExpandArgsBuffer, 0)
    }
    expandPass.end()
    return true
  }

  return {
    get ready() { return !dead && cullPipe !== null && expandPipe !== null },
    get frameBuffer() { return frameBuffer },
    get pieceRecsBuffer() { return pieceRecsBuffer },
    get solidDrawArgsBuffer() { return solidDrawArgsBuffer },
    get glassDrawArgsBuffer() { return glassDrawArgsBuffer },
    get visibleSolidFacesBuffer() { return visibleSolidFacesBuffer },
    get visibleGlassFacesBuffer() { return visibleGlassFacesBuffer },
    get bufferVersion() { return bufferVersion },
    frameF32,
    frameU32,
    pieceRecsF32: () => recsF32,
    pieceRecsI32: () => recsI32,
    pieceRecsU32: () => recsU32,
    ensureCapacity,
    upload,
    dispatch,
    warm,
    destroy() {
      if (dead) return
      dead = true
      cullPipe = null
      expandPipe = null
      cachedCullBg = null
      cachedSolidExpandBg = null
      cachedGlassExpandBg = null
      try { dummyHizTex.destroy() } catch { /* ignore */ }
      try { frameBuffer.destroy() } catch { /* ignore */ }
      try { solidDrawArgsBuffer.destroy() } catch { /* ignore */ }
      try { glassDrawArgsBuffer.destroy() } catch { /* ignore */ }
      try { solidExpandArgsBuffer.destroy() } catch { /* ignore */ }
      try { glassExpandArgsBuffer.destroy() } catch { /* ignore */ }
      try { resetDrawBuf.destroy() } catch { /* ignore */ }
      try { resetDispatchBuf.destroy() } catch { /* ignore */ }
      try { pieceRecsBuffer.destroy() } catch { /* ignore */ }
      try { solidSpansBuffer.destroy() } catch { /* ignore */ }
      try { glassSpansBuffer.destroy() } catch { /* ignore */ }
      try { visibleSolidFacesBuffer.destroy() } catch { /* ignore */ }
      try { visibleGlassFacesBuffer.destroy() } catch { /* ignore */ }
    },
  }
}
