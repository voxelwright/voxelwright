// #1498 R&D Spike runtime behind `?brickmap=1`:
// Self-contained WebGPU renderer, in-place GPU compute blast + incremental mip rebuild,
// interactive 1-block cross-sector SF showcase viewer, and honest paced A/B benchmark harness.
import { openGpu, type Gpu } from '../probe/gpu.ts'
import {
  applyDirtyBrickDelta,
  ATTR_MODE_DIRECT,
  ATTR_MODE_PALETTE16,
  ATTR_MODE_PALETTE4,
  ATTR_MODE_UNIFORM,
  BLOCK_DIM_X,
  BLOCK_DIM_Y,
  BLOCK_DIM_Z,
  BLOCK_SECTORS,
  BLOCK_SECTORS_X,
  BLOCK_SECTORS_Y,
  BLOCK_SECTORS_Z,
  encodeDirtyBrickDelta,
  generateSfShowcaseBlock,
  measureColorFidelity,
  packBrickmapBlock,
  packLegacy64TreeBlock,
  runCpuBlastReference,
  verifyGpuBrickParity,
  type BrickmapPackedBlock,
  type ColorFidelityStats,
  type Legacy64TreePackedBlock,
  type ShowcaseBlock,
} from './brickmap-spike-scene.ts'
import {
  BRICKMAP_BLIT_WGSL,
  BRICKMAP_EDIT_WGSL,
  BRICKMAP_LEGACY_TRACE_WGSL,
  BRICKMAP_MIP_WGSL,
  BRICKMAP_TRACE_WGSL,
  DIRTY_BUF_WORDS,
  DIRTY_IDS_OFF,
  MAX_DIRTY_BRICKS,
} from './brickmap-spike-wgsl.ts'
import { createComputePipelineAsync, createRenderPipelineAsync } from './pipeline-registry.ts'

export interface BrickmapSpikeOptions {
  readonly canvas: HTMLCanvasElement
  readonly query: URLSearchParams
}

export interface CameraSpec {
  readonly name: string
  readonly eye: readonly [number, number, number]
  readonly target: readonly [number, number, number]
  readonly fovDeg?: number
}

export interface BlastResult {
  readonly center: readonly [number, number, number]
  readonly radius: number
  readonly seed: number
  readonly gpuEditAndMipMs: number
  readonly gpuReadbackDeltaMs: number
  readonly dirtyBricks: number
  readonly dirtyMids: number
  readonly dirtySectors: number
  readonly carvedVoxelsGpu: number
  readonly carvedVoxelsCpu: number
  readonly touchedSectorsCpu: number[]
  readonly parityExact: boolean
  readonly occupancyMaskExact: boolean
  readonly dirtySetExact: boolean
  readonly deltaApplyExact: boolean
  readonly deltaPayloadBytes: number
  readonly cpuFullSectorRebuildMs: number
  readonly cpuFullSectorUploadBytes: number
  readonly deltaReductionRatio: number
  readonly speedupRatio: number
}

export interface LodQualityResult {
  readonly camera: string
  readonly width: number
  readonly height: number
  readonly areaMipPsnrDb: number
  readonly mostMipPsnrDb: number
  readonly areaMipRmse: number
  readonly mostMipRmse: number
  readonly psnrGainDb: number
}

export interface RaymarchBenchEntry {
  readonly camera: string
  readonly width: number
  readonly height: number
  readonly megapixels: number
  readonly brickmapFullMs: number
  readonly brickmapFullMsPerMp: number
  readonly brickmapMipMs: number
  readonly brickmapMipMsPerMp: number
  readonly legacyTreeMs: number
  readonly legacyTreeMsPerMp: number
  readonly brickmapVsLegacyRatio: number
  readonly mipVsFullRatio: number
}

export interface SpikeBenchmarkReport {
  readonly adapter: string
  readonly canTimestamp: boolean
  readonly block: {
    readonly dims: readonly [number, number, number]
    readonly sectors: number
    readonly nonEmptySectors: number
    readonly solidVoxels: number
    readonly brickCount: number
    readonly brickModes: {
      readonly uniform: number
      readonly palette4: number
      readonly palette16: number
      readonly direct: number
    }
  }
  readonly vram: {
    readonly brickmapTotalBytes: number
    readonly brickmapBytesPerSectorAll: number
    readonly brickmapBytesPerSectorNonEmpty: number
    readonly brickmapBreakdown: {
      readonly sectorHeaderBytes: number
      readonly midNodeBytes: number
      readonly brickTableBytes: number
      readonly brickTopoBytes: number
      readonly attrPoolBytes: number
    }
    readonly legacyTotalBytes: number
    readonly legacyBytesPerSectorAll: number
    readonly legacyBytesPerSectorNonEmpty: number
    readonly brickmapToLegacyVramRatio: number
    readonly gpuLedgerBytes: number
  }
  readonly colorFidelity: ColorFidelityStats
  readonly blast: BlastResult
  readonly lodQuality: readonly LodQualityResult[]
  readonly raymarch: readonly RaymarchBenchEntry[]
  readonly faults: readonly string[]
}

export interface BrickmapSpikeApi {
  readonly ready: Promise<void>
  setCamera(eye: readonly [number, number, number], target: readonly [number, number, number], fovDeg?: number): void
  setMode(opts: { lodMode?: number; attrMode?: number; renderMode?: number; forceMipLevel?: number; mipScale?: number }): void
  applyBlast(cx: number, cy: number, cz: number, radius: number, seed?: number): Promise<BlastResult>
  resetBlock(): Promise<void>
  renderOnce(width?: number, height?: number): Promise<void>
  runBenchmarks(): Promise<SpikeBenchmarkReport>
}

declare global {
  interface Window {
    __brickmapSpike?: BrickmapSpikeApi
  }
}

const BENCH_CAMERAS: readonly CameraSpec[] = [
  { name: 'street-corner', eye: [18, 26, 18], target: [128, 36, 100], fovDeg: 58 },
  { name: 'seam-closeup', eye: [110, 32, 30], target: [132, 34, 82], fovDeg: 54 },
  { name: 'elevated-block', eye: [14, 96, 16], target: [140, 30, 118], fovDeg: 55 },
]
const LOD_CAMERAS: readonly CameraSpec[] = [
  { name: 'mid-facade-lod', eye: [-42, 46, -42], target: [132, 42, 108], fovDeg: 52 },
  { name: 'far-block-lod', eye: [-130, 82, -130], target: [136, 40, 112], fovDeg: 52 },
]

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1
  return [v[0] / len, v[1] / len, v[2] / len]
}

function cross3(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

async function createCheckedShader(device: GPUDevice, label: string, code: string): Promise<GPUShaderModule> {
  const mod = device.createShaderModule({ label, code })
  const info = await mod.getCompilationInfo()
  const errs = info.messages.filter((m) => m.type === 'error')
  if (errs.length) {
    throw new Error(`${label} WGSL error:\n${errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('\n')}`)
  }
  return mod
}

function writeStorageBuffer(device: GPUDevice, label: string, data: ArrayBufferView<ArrayBuffer>, usage: GPUBufferUsageFlags): GPUBuffer {
  const size = Math.max(16, (data.byteLength + 15) & ~15)
  const buf = device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(buf, 0, data)
  return buf
}

export async function runBrickmapSpike({ canvas, query }: BrickmapSpikeOptions): Promise<void> {
  // Hide default game HUD clutter so the spike canvas & minimal diagnostic HUD stand cleanly.
  for (const id of ['hud', 'aim', 'tools', 'boom']) {
    const el = document.getElementById(id)
    if (el) el.style.display = 'none'
  }

  const hud = document.createElement('div')
  hud.id = 'brickmap-hud'
  hud.style.cssText =
    'position:fixed;left:12px;top:12px;z-index:20;padding:10px 12px;border-radius:8px;' +
    'background:rgba(12,16,22,0.82);color:#e8ecf1;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;' +
    'border:1px solid rgba(180,210,230,0.22);max-width:460px;pointer-events:none;white-space:pre-wrap;'
  hud.textContent = '#1498 Brickmap R&D Spike — generating 32-sector SF showcase block...'
  document.body.appendChild(hud)

  let resolveReady!: () => void
  let rejectReady!: (e: unknown) => void
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res
    rejectReady = rej
  })

  // State exposed to interactive controls & test harness.
  let camEye: [number, number, number] = [18, 28, 18]
  let camTarget: [number, number, number] = [128, 36, 100]
  let camFovDeg = 58
  let lodMode = Number(query.get('lodMode') ?? '0') || 0 // 0=full, 1=areaMip, 2=mostMip, 3=split
  let attrMode = Number(query.get('attrMode') ?? '0') || 0 // 0=rgb565+pbr, 1=256-quantized
  let renderMode = Number(query.get('renderMode') ?? '0') || 0 // 0=brickmap, 1=legacy64tree
  let forceMipLevel = Number(query.get('forceMip') ?? '0') || 0 // 0=auto, 1=brickMip, 2=midMip
  let mipScale = Number(query.get('mipScale') ?? '1.0') || 1.0
  let pausedLoop = query.get('bench') === '1'
  let lastBlastSummary = 'none (press B to blast sector seam)'

  let gpu!: Gpu
  let device!: GPUDevice
  let block!: ShowcaseBlock
  let packed!: BrickmapPackedBlock
  let legacy!: Legacy64TreePackedBlock
  let colorFidelity!: ColorFidelityStats

  // GPU buffers
  let bSectors!: GPUBuffer
  let bMids!: GPUBuffer
  let bBrickTable!: GPUBuffer
  let bBricks!: GPUBuffer
  let bBrickMost!: GPUBuffer
  let bAttrPool!: GPUBuffer
  let bLegacyRoots!: GPUBuffer
  let bLegacyPool!: GPUBuffer
  let bLegacyPalette!: GPUBuffer
  let bDirtyBuf!: GPUBuffer
  let bEditUniform!: GPUBuffer
  let bTraceUniform!: GPUBuffer
  let bBlitUniform!: GPUBuffer
  let bReadbackDirty!: GPUBuffer
  let bReadbackTopo!: GPUBuffer

  // Pipelines
  let editPipe!: GPUComputePipeline
  let mipBrickPipe!: GPUComputePipeline
  let mipMidPipe!: GPUComputePipeline
  let mipSectorPipe!: GPUComputePipeline
  let traceBrickPipe!: GPUComputePipeline
  let traceLegacyPipe!: GPUComputePipeline
  let blitPipe!: GPURenderPipeline
  let blitSampler!: GPUSampler

  // Bind groups
  let editBg!: GPUBindGroup
  let mipBg!: GPUBindGroup
  let outTex!: GPUTexture
  let outW = 0
  let outH = 0
  let traceBrickBg!: GPUBindGroup
  let traceLegacyBg!: GPUBindGroup
  let blitBg!: GPUBindGroup
  let ctx!: GPUCanvasContext

  const zeroDirty = new Uint32Array(new ArrayBuffer(DIRTY_BUF_WORDS * 4))
  // Live CPU shadow copy of BrickTopo used to verify exact dirty-ID sets and end-to-end BMD1 delta application.
  let cpuShadowTopo = new Uint32Array(new ArrayBuffer(4))
  // Serializes GPU edit/readback/reset/benchmark calls so overlapping hotkeys never race on shared staging buffers.
  let opQueue: Promise<unknown> = Promise.resolve()
  const enqueueOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opQueue.then(fn, fn)
    opQueue = next.then(() => undefined, () => undefined)
    return next
  }

  const updateHud = () => {
    if (!packed || !legacy) return
    const lodLabel = ['Full 10cm', 'Area-Avg Mip LOD', 'Discrete most() LOD', 'Split (L=AreaMip | R=most)'][lodMode] ?? 'Full'
    const rndLabel = renderMode === 0 ? 'Brickmap (Decoupled Topo)' : 'Legacy 64-Tree (tree.rs)'
    const attrLabel = attrMode === 0 ? 'RGB565 + PBR' : '256-Color Quant'
    hud.textContent =
      `#1498 Brickmap R&D Spike (?brickmap=1)  [32 sectors: 256x128x256]\n` +
      `Renderer [T]: ${rndLabel}\n` +
      `LOD Mode [M]: ${lodLabel}  |  Attrs [P]: ${attrLabel}\n` +
      `VRAM/sector : ${(packed.stats.bytesPerSectorNonEmpty / 1024).toFixed(1)} KiB/active (${(packed.stats.totalProductionBytes / 1024).toFixed(0)} KiB total)\n` +
      `Legacy tree : ${(legacy.stats.bytesPerSectorNonEmpty / 1024).toFixed(1)} KiB/active (${(legacy.stats.totalBytes / 1024).toFixed(0)} KiB total)\n` +
      `Bricks (${packed.brickCount}): U=${packed.modeCounts[ATTR_MODE_UNIFORM]} P4=${packed.modeCounts[ATTR_MODE_PALETTE4]} P16=${packed.modeCounts[ATTR_MODE_PALETTE16]} D=${packed.modeCounts[ATTR_MODE_DIRECT]}\n` +
      `Last Blast  : ${lastBlastSummary}\n` +
      `Keys: [B] Blast seam  [R] Reset  [M] LOD  [T] Tree A/B  [P] Color  Drag: orbit`
  }

  const ensureOutTex = (w: number, h: number) => {
    const rw = Math.max(64, Math.min(2560, Math.round(w)))
    const rh = Math.max(64, Math.min(1440, Math.round(h)))
    if (outTex && outW === rw && outH === rh) return
    outTex?.destroy()
    outW = rw
    outH = rh
    outTex = device.createTexture({
      label: 'brickmap-out',
      size: [rw, rh],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    traceBrickBg = device.createBindGroup({
      layout: traceBrickPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bTraceUniform } },
        { binding: 1, resource: { buffer: bSectors } },
        { binding: 2, resource: { buffer: bMids } },
        { binding: 3, resource: { buffer: bBrickTable } },
        { binding: 4, resource: { buffer: bBricks } },
        { binding: 5, resource: { buffer: bBrickMost } },
        { binding: 6, resource: { buffer: bAttrPool } },
        { binding: 7, resource: outTex.createView() },
      ],
    })
    traceLegacyBg = device.createBindGroup({
      layout: traceLegacyPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bTraceUniform } },
        { binding: 1, resource: { buffer: bLegacyRoots } },
        { binding: 2, resource: { buffer: bLegacyPool } },
        { binding: 3, resource: { buffer: bLegacyPalette } },
        { binding: 4, resource: outTex.createView() },
      ],
    })
    blitBg = device.createBindGroup({
      layout: blitPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: outTex.createView() },
        { binding: 1, resource: blitSampler },
        { binding: 2, resource: { buffer: bBlitUniform } },
      ],
    })
  }

  const writeTraceUniforms = (
    w: number,
    h: number,
    opts?: { lodMode?: number; attrMode?: number; forceMipLevel?: number; mipScale?: number; ssaa?: number },
  ) => {
    const fwd = normalize3([camTarget[0] - camEye[0], camTarget[1] - camEye[1], camTarget[2] - camEye[2]])
    const right = normalize3(cross3(fwd, [0, 1, 0]))
    const up = normalize3(cross3(right, fwd))
    const tanHalfY = Math.tan((camFovDeg * Math.PI) / 360)
    const aspect = w / Math.max(1, h)
    const sunDir = normalize3([-0.55, 0.76, -0.34])

    const ab = new ArrayBuffer(7 * 16)
    const f32 = new Float32Array(ab)
    const u32 = new Uint32Array(ab)
    f32.set([camEye[0], camEye[1], camEye[2], tanHalfY], 0)
    f32.set([fwd[0], fwd[1], fwd[2], aspect], 4)
    f32.set([right[0], right[1], right[2], opts?.mipScale ?? mipScale], 8)
    f32.set([up[0], up[1], up[2], opts?.ssaa ?? 1], 12)
    f32.set([sunDir[0], sunDir[1], sunDir[2], 0.92], 16)
    u32.set([w >>> 0, h >>> 0, (opts?.lodMode ?? lodMode) >>> 0, (opts?.attrMode ?? attrMode) >>> 0], 20)
    u32.set([BLOCK_SECTORS_X, BLOCK_SECTORS_Y, BLOCK_SECTORS_Z, (opts?.forceMipLevel ?? forceMipLevel) >>> 0], 24)
    device.queue.writeBuffer(bTraceUniform, 0, ab)
  }

  const encodeTracePass = (enc: GPUCommandEncoder, useLegacy: boolean, w: number, h: number) => {
    const pass = enc.beginComputePass({ label: useLegacy ? 'brickmap-trace-legacy' : 'brickmap-trace' })
    pass.setPipeline(useLegacy ? traceLegacyPipe : traceBrickPipe)
    pass.setBindGroup(0, useLegacy ? traceLegacyBg : traceBrickBg)
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1)
    pass.end()
  }

  const uploadFreshBuffers = () => {
    device.queue.writeBuffer(bSectors, 0, packed.sectorHeaders)
    device.queue.writeBuffer(bMids, 0, packed.midNodes)
    device.queue.writeBuffer(bBricks, 0, packed.brickTopo)
    device.queue.writeBuffer(bBrickMost, 0, packed.brickMost)
    device.queue.writeBuffer(bDirtyBuf, 0, zeroDirty)
    cpuShadowTopo = new Uint32Array(new ArrayBuffer(packed.brickTopo.byteLength))
    cpuShadowTopo.set(packed.brickTopo)
  }

  const applyBlastNow = async (cx: number, cy: number, cz: number, radius: number, seed = 1498): Promise<BlastResult> => {
    // 1. CPU reference + genuine full-sector rebuild timing (kept on separate copy until GPU commits).
    const { mutatedAttrs, ref } = runCpuBlastReference(block.attrs, cx, cy, cz, radius, seed)

    // 2. Dispatch GPU in-place carve + incremental dirty-brick/mid/sector mip rebuild.
    const maxR = Math.ceil((radius * 44) / 16) + 4
    const bMinX = Math.max(0, Math.floor((cx - maxR) / 4))
    const bMinY = Math.max(0, Math.floor((cy - maxR) / 4))
    const bMinZ = Math.max(0, Math.floor((cz - maxR) / 4))
    const bMaxX = Math.min((BLOCK_DIM_X >> 2) - 1, Math.floor((cx + maxR) / 4))
    const bMaxY = Math.min((BLOCK_DIM_Y >> 2) - 1, Math.floor((cy + maxR) / 4))
    const bMaxZ = Math.min((BLOCK_DIM_Z >> 2) - 1, Math.floor((cz + maxR) / 4))
    const spanX = Math.max(1, bMaxX - bMinX + 1)
    const spanY = Math.max(1, bMaxY - bMinY + 1)
    const spanZ = Math.max(1, bMaxZ - bMinZ + 1)
    const totalCandidateBricks = spanX * spanY * spanZ

    const editAb = new ArrayBuffer(4 * 16)
    const ef = new Float32Array(editAb)
    const eu = new Uint32Array(editAb)
    ef.set([cx, cy, cz, radius], 0)
    eu.set([bMinX, bMinY, bMinZ, seed >>> 0], 4)
    eu.set([spanX, spanY, spanZ, 0], 8)
    eu.set([BLOCK_SECTORS_X, BLOCK_SECTORS_Y, BLOCK_SECTORS_Z, MAX_DIRTY_BRICKS], 12)

    device.queue.writeBuffer(bDirtyBuf, 0, zeroDirty, 0, DIRTY_IDS_OFF)
    device.queue.writeBuffer(bEditUniform, 0, editAb)

    const tGpu0 = performance.now()
    const enc = device.createCommandEncoder({ label: 'brickmap-blast' })
    {
      const p1 = enc.beginComputePass({ label: 'cs-edit-bricks' })
      p1.setPipeline(editPipe)
      p1.setBindGroup(0, editBg)
      p1.dispatchWorkgroups(totalCandidateBricks, 1, 1)
      p1.end()
    }
    {
      const p2 = enc.beginComputePass({ label: 'cs-rebuild-brick-mips' })
      p2.setPipeline(mipBrickPipe)
      p2.setBindGroup(0, mipBg)
      p2.dispatchWorkgroups(Math.min(totalCandidateBricks, MAX_DIRTY_BRICKS), 1, 1)
      p2.end()
    }
    {
      const p3 = enc.beginComputePass({ label: 'cs-rebuild-mid-mips' })
      p3.setPipeline(mipMidPipe)
      p3.setBindGroup(0, mipBg)
      p3.dispatchWorkgroups(Math.max(1, packed.midCount), 1, 1)
      p3.end()
    }
    {
      const p4 = enc.beginComputePass({ label: 'cs-rebuild-sector-mips' })
      p4.setPipeline(mipSectorPipe)
      p4.setBindGroup(0, mipBg)
      p4.dispatchWorkgroups(BLOCK_SECTORS, 1, 1)
      p4.end()
    }
    device.queue.submit([enc.finish()])
    await device.queue.onSubmittedWorkDone()
    const gpuEditAndMipMs = performance.now() - tGpu0

    // 3. Read back dirty metadata + full topology for bit-for-bit occupancy parity & BMD1 delta-receiver verification.
    const tRead0 = performance.now()
    const rEnc = device.createCommandEncoder({ label: 'brickmap-delta-readback' })
    rEnc.copyBufferToBuffer(bDirtyBuf, 0, bReadbackDirty, 0, DIRTY_BUF_WORDS * 4)
    rEnc.copyBufferToBuffer(bBricks, 0, bReadbackTopo, 0, packed.brickTopo.byteLength)
    device.queue.submit([rEnc.finish()])

    await Promise.all([
      bReadbackDirty.mapAsync(GPUMapMode.READ),
      bReadbackTopo.mapAsync(GPUMapMode.READ),
    ])
    const dirtyCopy = new Uint32Array(bReadbackDirty.getMappedRange().slice(0))
    const gpuTopo = new Uint32Array(bReadbackTopo.getMappedRange().slice(0))
    bReadbackDirty.unmap()
    bReadbackTopo.unmap()
    const gpuReadbackDeltaMs = performance.now() - tRead0

    const dirtyBricks = dirtyCopy[0]
    const carvedVoxelsGpu = dirtyCopy[1]
    const dirtyMids = dirtyCopy[2]
    const dirtySectors = dirtyCopy[3]
    const dirtyIds = dirtyCopy.subarray(DIRTY_IDS_OFF, DIRTY_IDS_OFF + Math.min(dirtyBricks, MAX_DIRTY_BRICKS))

    // Verify true bit-for-bit 64-bit occupancy parity across every brick AND exact dirty brick ID set!
    const parity = verifyGpuBrickParity(packed, cpuShadowTopo, mutatedAttrs, gpuTopo, dirtyIds, dirtyBricks)

    // Encode BMD1 delta packet and apply it end-to-end onto the receiver's pre-blast shadow topology.
    const deltaPacket = encodeDirtyBrickDelta(dirtyIds, dirtyBricks, gpuTopo)
    const receiverTopo = new Uint32Array(new ArrayBuffer(cpuShadowTopo.byteLength))
    receiverTopo.set(cpuShadowTopo)
    applyDirtyBrickDelta(receiverTopo, deltaPacket)
    let deltaApplyExact = receiverTopo.length === gpuTopo.length
    if (deltaApplyExact) {
      for (let i = 0; i < gpuTopo.length; i++) {
        if (receiverTopo[i] !== gpuTopo[i]) {
          deltaApplyExact = false
          break
        }
      }
    }

    // Commit CPU state only after GPU execution and readback succeeded.
    block.attrs.set(mutatedAttrs)
    cpuShadowTopo.set(gpuTopo)

    const parityExact =
      carvedVoxelsGpu === ref.carvedVoxels
      && dirtyBricks === ref.touchedBricks
      && parity.occupancyExact
      && parity.dirtySetExact
    const deltaPayloadBytes = deltaPacket.byteLength

    lastBlastSummary =
      `${gpuEditAndMipMs.toFixed(2)} ms GPU (${dirtyBricks} bricks / ${dirtySectors} sectors, ${carvedVoxelsGpu} vox) ` +
      `vs ${ref.cpuFullSectorRebuildMs.toFixed(1)} ms CPU | delta ${(deltaPayloadBytes / 1024).toFixed(1)} KiB vs ${(ref.fullSectorUploadBytes / 1024).toFixed(1)} KiB`
    updateHud()

    return {
      center: [cx, cy, cz],
      radius,
      seed,
      gpuEditAndMipMs,
      gpuReadbackDeltaMs,
      dirtyBricks,
      dirtyMids,
      dirtySectors,
      carvedVoxelsGpu,
      carvedVoxelsCpu: ref.carvedVoxels,
      touchedSectorsCpu: ref.touchedSectors,
      parityExact,
      occupancyMaskExact: parity.occupancyExact,
      dirtySetExact: parity.dirtySetExact,
      deltaApplyExact,
      deltaPayloadBytes,
      cpuFullSectorRebuildMs: ref.cpuFullSectorRebuildMs,
      cpuFullSectorUploadBytes: ref.fullSectorUploadBytes,
      deltaReductionRatio: ref.fullSectorUploadBytes / Math.max(1, deltaPayloadBytes),
      speedupRatio: ref.cpuFullSectorRebuildMs / Math.max(0.01, gpuEditAndMipMs),
    }
  }

  const applyBlast = (cx: number, cy: number, cz: number, radius: number, seed = 1498): Promise<BlastResult> =>
    enqueueOp(() => applyBlastNow(cx, cy, cz, radius, seed))

  const readOutTexRgba = async (w: number, h: number): Promise<Uint8Array<ArrayBuffer>> => {
    const bytesPerRow = (w * 4 + 255) & ~255
    const size = bytesPerRow * h
    const staging = device.createBuffer({ label: 'brickmap-read-tex', size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder({ label: 'brickmap-copy-tex' })
    enc.copyTextureToBuffer({ texture: outTex }, { buffer: staging, bytesPerRow }, [w, h, 1])
    device.queue.submit([enc.finish()])
    await staging.mapAsync(GPUMapMode.READ)
    const mapped = new Uint8Array(staging.getMappedRange())
    const out = new Uint8Array(new ArrayBuffer(w * h * 4))
    for (let y = 0; y < h; y++) {
      out.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + w * 4), y * w * 4)
    }
    staging.unmap()
    staging.destroy()
    return out
  }

  const paceKernel = async (useLegacy: boolean, lod: number, w: number, h: number, iters: number): Promise<number> => {
    ensureOutTex(w, h)
    writeTraceUniforms(w, h, { lodMode: lod, attrMode: 0, forceMipLevel: 0, mipScale: 1.0, ssaa: 1 })
    // Warmup 2 dispatches
    {
      const warm = device.createCommandEncoder()
      encodeTracePass(warm, useLegacy, w, h)
      encodeTracePass(warm, useLegacy, w, h)
      device.queue.submit([warm.finish()])
      await device.queue.onSubmittedWorkDone()
    }
    const readPix = device.createBuffer({ label: 'pace-pix', size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const t0 = performance.now()
    const enc = device.createCommandEncoder()
    for (let i = 0; i < iters; i++) encodeTracePass(enc, useLegacy, w, h)
    enc.copyTextureToBuffer({ texture: outTex }, { buffer: readPix, bytesPerRow: 256 }, [1, 1, 1])
    device.queue.submit([enc.finish()])
    await readPix.mapAsync(GPUMapMode.READ)
    readPix.unmap()
    const elapsed = performance.now() - t0
    readPix.destroy()
    return elapsed / iters
  }

  const renderOnce = async (w = canvas.clientWidth || 1280, h = canvas.clientHeight || 720) => {
    const rw = Math.max(64, Math.min(2560, Math.round(w)))
    const rh = Math.max(64, Math.min(1440, Math.round(h)))
    if (canvas.width !== rw || canvas.height !== rh) {
      canvas.width = rw
      canvas.height = rh
    }
    ensureOutTex(rw, rh)
    writeTraceUniforms(rw, rh)
    device.queue.writeBuffer(bBlitUniform, 0, new Uint32Array([lodMode === 3 ? 1 : 0, 0, 0, 0]))
    const enc = device.createCommandEncoder({ label: 'brickmap-frame' })
    encodeTracePass(enc, renderMode === 1, rw, rh)
    const view = ctx.getCurrentTexture().createView()
    const rp = enc.beginRenderPass({
      label: 'brickmap-blit',
      colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.06, g: 0.08, b: 0.11, a: 1 } }],
    })
    rp.setPipeline(blitPipe)
    rp.setBindGroup(0, blitBg)
    rp.draw(3)
    rp.end()
    device.queue.submit([enc.finish()])
    await device.queue.onSubmittedWorkDone()
  }

  const resetBlockNow = async () => {
    block = generateSfShowcaseBlock()
    packed = packBrickmapBlock(block.attrs)
    uploadFreshBuffers()
    lastBlastSummary = 'reset to intact SF block'
    updateHud()
    await device.queue.onSubmittedWorkDone()
  }

  const resetBlock = (): Promise<void> => enqueueOp(() => resetBlockNow())

  const runBenchmarks = (): Promise<SpikeBenchmarkReport> => enqueueOp(async () => {
    const prevPaused = pausedLoop
    pausedLoop = true
    const savedEye: [number, number, number] = [...camEye]
    const savedTarget: [number, number, number] = [...camTarget]
    const savedFov = camFovDeg

    try {
      await resetBlockNow()

      // 1. Interleaved paced raymarch benchmarks (Brickmap Full vs Brickmap Area-Mip vs Legacy 64-Tree).
      const bw = 1280
      const bh = 720
      const mp = (bw * bh) / 1_000_000
      const iters = 12
      const raymarch: RaymarchBenchEntry[] = []

      for (const cam of BENCH_CAMERAS) {
        camEye = [cam.eye[0], cam.eye[1], cam.eye[2]]
        camTarget = [cam.target[0], cam.target[1], cam.target[2]]
        camFovDeg = cam.fovDeg ?? 58

        // Interleave A/B/C twice to cancel shared-GPU load drift (per raw-webgpu/SKILL.md).
        const b1 = await paceKernel(false, 0, bw, bh, iters)
        const l1 = await paceKernel(true, 0, bw, bh, iters)
        const m1 = await paceKernel(false, 1, bw, bh, iters)
        const l2 = await paceKernel(true, 0, bw, bh, iters)
        const b2 = await paceKernel(false, 0, bw, bh, iters)
        const m2 = await paceKernel(false, 1, bw, bh, iters)

        const brickFull = (b1 + b2) * 0.5
        const legacyMs = (l1 + l2) * 0.5
        const brickMip = (m1 + m2) * 0.5

        raymarch.push({
          camera: cam.name,
          width: bw,
          height: bh,
          megapixels: mp,
          brickmapFullMs: brickFull,
          brickmapFullMsPerMp: brickFull / mp,
          brickmapMipMs: brickMip,
          brickmapMipMsPerMp: brickMip / mp,
          legacyTreeMs: legacyMs,
          legacyTreeMsPerMp: legacyMs / mp,
          brickmapVsLegacyRatio: brickFull / Math.max(1e-6, legacyMs),
          mipVsFullRatio: brickMip / Math.max(1e-6, brickFull),
        })
      }

      // 2. LOD Fidelity benchmark: 4x SSAA full-res ground truth vs Area-Averaged Mip LOD vs Discrete `most()` LOD.
      const lw = 384
      const lh = 256
      ensureOutTex(lw, lh)
      const lodQuality: LodQualityResult[] = []

      for (const cam of LOD_CAMERAS) {
        camEye = [cam.eye[0], cam.eye[1], cam.eye[2]]
        camTarget = [cam.target[0], cam.target[1], cam.target[2]]
        camFovDeg = cam.fovDeg ?? 52

        // Ground truth: 2x2 (4x) supersampled full-resolution 10cm voxel trace.
        writeTraceUniforms(lw, lh, { lodMode: 0, attrMode: 0, forceMipLevel: 0, mipScale: 1.0, ssaa: 2 })
        {
          const enc = device.createCommandEncoder()
          encodeTracePass(enc, false, lw, lh)
          device.queue.submit([enc.finish()])
        }
        const refImg = await readOutTexRgba(lw, lh)

        // Candidate A: Area-Averaged Mip LOD (forced brick-level mip so LOD filter quality is directly isolated).
        writeTraceUniforms(lw, lh, { lodMode: 1, attrMode: 0, forceMipLevel: 1, mipScale: 1.0, ssaa: 1 })
        {
          const enc = device.createCommandEncoder()
          encodeTracePass(enc, false, lw, lh)
          device.queue.submit([enc.finish()])
        }
        const areaImg = await readOutTexRgba(lw, lh)

        // Candidate B: Discrete Majority-Vote `most()` LOD (matching tree.rs:256).
        writeTraceUniforms(lw, lh, { lodMode: 2, attrMode: 0, forceMipLevel: 1, mipScale: 1.0, ssaa: 1 })
        {
          const enc = device.createCommandEncoder()
          encodeTracePass(enc, false, lw, lh)
          device.queue.submit([enc.finish()])
        }
        const mostImg = await readOutTexRgba(lw, lh)

        let sseArea = 0
        let sseMost = 0
        const pxCount = lw * lh
        for (let i = 0; i < pxCount; i++) {
          const o = i * 4
          for (let c = 0; c < 3; c++) {
            const da = (refImg[o + c] - areaImg[o + c]) / 255
            const dm = (refImg[o + c] - mostImg[o + c]) / 255
            sseArea += da * da
            sseMost += dm * dm
          }
        }
        const mseArea = sseArea / (pxCount * 3)
        const mseMost = sseMost / (pxCount * 3)
        const areaMipRmse = Math.sqrt(mseArea)
        const mostMipRmse = Math.sqrt(mseMost)
        const areaMipPsnrDb = 10 * Math.log10(1 / Math.max(1e-10, mseArea))
        const mostMipPsnrDb = 10 * Math.log10(1 / Math.max(1e-10, mseMost))

        lodQuality.push({
          camera: cam.name,
          width: lw,
          height: lh,
          areaMipPsnrDb,
          mostMipPsnrDb,
          areaMipRmse,
          mostMipRmse,
          psnrGainDb: areaMipPsnrDb - mostMipPsnrDb,
        })
      }

      // 3. Cross-sector GPU compute blast directly on the 4-sector seam (X=128, Y=26, Z=68: Victorian facade + sidewalk seam!).
      // Radius 18 cells (1.8 m) spans X=110..146 (sectors 1&2), Y=8..44, Z=50..86 (sectors 0&1 -> 4 sectors simultaneously!).
      const blast = await applyBlastNow(128, 26, 68, 18, 1498)

      // Restore showcase view and draw post-blast crater onto canvas for visual inspection.
      camEye = [savedEye[0], savedEye[1], savedEye[2]]
      camTarget = [savedTarget[0], savedTarget[1], savedTarget[2]]
      camFovDeg = savedFov
      await renderOnce(canvas.clientWidth || 1280, canvas.clientHeight || 720)

      const ledgerSnap = gpu.ledger.snapshot()
      const adapterInfo = (gpu.adapter as unknown as { info?: { description?: string; vendor?: string; architecture?: string } }).info
      const adapterName = adapterInfo
        ? [adapterInfo.vendor, adapterInfo.architecture, adapterInfo.description].filter(Boolean).join(' ')
        : 'WebGPU adapter'

      return {
        adapter: adapterName || 'WebGPU adapter',
        canTimestamp: gpu.canTime,
        block: {
          dims: [BLOCK_DIM_X, BLOCK_DIM_Y, BLOCK_DIM_Z],
          sectors: packed.sectorCount,
          nonEmptySectors: packed.nonEmptySectors,
          solidVoxels: block.solidVoxels,
          brickCount: packed.brickCount,
          brickModes: {
            uniform: packed.modeCounts[ATTR_MODE_UNIFORM],
            palette4: packed.modeCounts[ATTR_MODE_PALETTE4],
            palette16: packed.modeCounts[ATTR_MODE_PALETTE16],
            direct: packed.modeCounts[ATTR_MODE_DIRECT],
          },
        },
        vram: {
          brickmapTotalBytes: packed.stats.totalProductionBytes,
          brickmapBytesPerSectorAll: packed.stats.bytesPerSectorAll,
          brickmapBytesPerSectorNonEmpty: packed.stats.bytesPerSectorNonEmpty,
          brickmapBreakdown: {
            sectorHeaderBytes: packed.stats.sectorHeaderBytes,
            midNodeBytes: packed.stats.midNodeBytes,
            brickTableBytes: packed.stats.brickTableBytes,
            brickTopoBytes: packed.stats.brickTopoBytes,
            attrPoolBytes: packed.stats.attrPoolBytes,
          },
          legacyTotalBytes: legacy.stats.totalBytes,
          legacyBytesPerSectorAll: legacy.stats.bytesPerSectorAll,
          legacyBytesPerSectorNonEmpty: legacy.stats.bytesPerSectorNonEmpty,
          brickmapToLegacyVramRatio: packed.stats.totalProductionBytes / Math.max(1, legacy.stats.totalBytes),
          gpuLedgerBytes: ledgerSnap.totalBytes,
        },
        colorFidelity,
        blast,
        lodQuality,
        raymarch,
        faults: [...gpu.faults],
      }
    } finally {
      pausedLoop = prevPaused
    }
  })

  window.__brickmapSpike = {
    ready,
    setCamera(eye, target, fovDeg = 58) {
      camEye = [eye[0], eye[1], eye[2]]
      camTarget = [target[0], target[1], target[2]]
      camFovDeg = fovDeg
    },
    setMode(opts) {
      if (opts.lodMode !== undefined) lodMode = opts.lodMode
      if (opts.attrMode !== undefined) attrMode = opts.attrMode
      if (opts.renderMode !== undefined) renderMode = opts.renderMode
      if (opts.forceMipLevel !== undefined) forceMipLevel = opts.forceMipLevel
      if (opts.mipScale !== undefined) mipScale = opts.mipScale
      updateHud()
    },
    applyBlast,
    resetBlock,
    renderOnce,
    runBenchmarks,
  }

  try {
    block = generateSfShowcaseBlock()
    colorFidelity = measureColorFidelity(block)
    packed = packBrickmapBlock(block.attrs)
    legacy = packLegacy64TreeBlock(block.attrs)

    gpu = await openGpu()
    device = gpu.device
    ctx = canvas.getContext('webgpu') as GPUCanvasContext
    ctx.configure({ device, format: gpu.format, alphaMode: 'opaque' })

    // Allocate GPU buffers.
    const RW = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
    const RO = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    bSectors = writeStorageBuffer(device, 'bm-sectors', packed.sectorHeaders, RW)
    bMids = writeStorageBuffer(device, 'bm-mids', packed.midNodes, RW)
    bBrickTable = writeStorageBuffer(device, 'bm-brick-table', packed.brickTable, RO)
    bBricks = writeStorageBuffer(device, 'bm-brick-topo', packed.brickTopo, RW)
    cpuShadowTopo = new Uint32Array(new ArrayBuffer(packed.brickTopo.byteLength))
    cpuShadowTopo.set(packed.brickTopo)
    bBrickMost = writeStorageBuffer(device, 'bm-brick-most', packed.brickMost, RW)
    bAttrPool = writeStorageBuffer(device, 'bm-attr-pool', packed.attrPool, RO)
    bLegacyRoots = writeStorageBuffer(device, 'bm-legacy-roots', legacy.sectorRoots, RO)
    bLegacyPool = writeStorageBuffer(device, 'bm-legacy-pool', legacy.pool, RO)
    bLegacyPalette = writeStorageBuffer(device, 'bm-legacy-palette', legacy.paletteLin, RO)

    bDirtyBuf = device.createBuffer({ label: 'bm-dirty-buf', size: DIRTY_BUF_WORDS * 4, usage: RW })
    bEditUniform = device.createBuffer({ label: 'bm-edit-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    bTraceUniform = device.createBuffer({ label: 'bm-trace-u', size: 7 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    bBlitUniform = device.createBuffer({ label: 'bm-blit-u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })

    bReadbackDirty = device.createBuffer({ label: 'bm-rb-dirty', size: DIRTY_BUF_WORDS * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    bReadbackTopo = device.createBuffer({ label: 'bm-rb-topo', size: packed.brickTopo.byteLength, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    // Compile shaders & pipelines (strictly <= 7 storage buffers per compute stage).
    const [editMod, mipMod, traceMod, legacyTraceMod, blitMod] = await Promise.all([
      createCheckedShader(device, 'brickmap-edit', BRICKMAP_EDIT_WGSL),
      createCheckedShader(device, 'brickmap-mip', BRICKMAP_MIP_WGSL),
      createCheckedShader(device, 'brickmap-trace', BRICKMAP_TRACE_WGSL),
      createCheckedShader(device, 'brickmap-legacy-trace', BRICKMAP_LEGACY_TRACE_WGSL),
      createCheckedShader(device, 'brickmap-blit', BRICKMAP_BLIT_WGSL),
    ])

    const editBgl = device.createBindGroupLayout({
      label: 'bm-edit-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const mipBgl = device.createBindGroupLayout({
      label: 'bm-mip-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    })
    const traceBrickBgl = device.createBindGroupLayout({
      label: 'bm-trace-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
      ],
    })
    const traceLegacyBgl = device.createBindGroupLayout({
      label: 'bm-legacy-trace-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
      ],
    })

    const editLayout = device.createPipelineLayout({ bindGroupLayouts: [editBgl] })
    const mipLayout = device.createPipelineLayout({ bindGroupLayouts: [mipBgl] })
    const traceBrickLayout = device.createPipelineLayout({ bindGroupLayouts: [traceBrickBgl] })
    const traceLegacyLayout = device.createPipelineLayout({ bindGroupLayouts: [traceLegacyBgl] })

    ;[editPipe, mipBrickPipe, mipMidPipe, mipSectorPipe, traceBrickPipe, traceLegacyPipe, blitPipe] = await Promise.all([
      createComputePipelineAsync(device, { label: 'bm-edit', layout: editLayout, compute: { module: editMod, entryPoint: 'cs_edit_bricks' } }, { warmPhase: 'lazy' }),
      createComputePipelineAsync(device, { label: 'bm-mip-brick', layout: mipLayout, compute: { module: mipMod, entryPoint: 'cs_rebuild_brick_mips' } }, { warmPhase: 'lazy' }),
      createComputePipelineAsync(device, { label: 'bm-mip-mid', layout: mipLayout, compute: { module: mipMod, entryPoint: 'cs_rebuild_mid_mips' } }, { warmPhase: 'lazy' }),
      createComputePipelineAsync(device, { label: 'bm-mip-sector', layout: mipLayout, compute: { module: mipMod, entryPoint: 'cs_rebuild_sector_mips' } }, { warmPhase: 'lazy' }),
      createComputePipelineAsync(device, { label: 'bm-trace', layout: traceBrickLayout, compute: { module: traceMod, entryPoint: 'cs_trace_brickmap' } }, { warmPhase: 'lazy' }),
      createComputePipelineAsync(device, { label: 'bm-trace-legacy', layout: traceLegacyLayout, compute: { module: legacyTraceMod, entryPoint: 'cs_trace_legacy' } }, { warmPhase: 'lazy' }),
      createRenderPipelineAsync(device, {
        label: 'bm-blit',
        layout: 'auto',
        vertex: { module: blitMod, entryPoint: 'vs_blit' },
        fragment: { module: blitMod, entryPoint: 'fs_blit', targets: [{ format: gpu.format }] },
      }, { warmPhase: 'lazy' }),
    ])

    blitSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
    editBg = device.createBindGroup({
      layout: editBgl,
      entries: [
        { binding: 0, resource: { buffer: bEditUniform } },
        { binding: 1, resource: { buffer: bSectors } },
        { binding: 2, resource: { buffer: bMids } },
        { binding: 3, resource: { buffer: bBrickTable } },
        { binding: 4, resource: { buffer: bBricks } },
        { binding: 5, resource: { buffer: bAttrPool } },
        { binding: 6, resource: { buffer: bDirtyBuf } },
      ],
    })
    mipBg = device.createBindGroup({
      layout: mipBgl,
      entries: [
        { binding: 0, resource: { buffer: bSectors } },
        { binding: 1, resource: { buffer: bMids } },
        { binding: 2, resource: { buffer: bBrickTable } },
        { binding: 3, resource: { buffer: bBricks } },
        { binding: 4, resource: { buffer: bBrickMost } },
        { binding: 5, resource: { buffer: bAttrPool } },
        { binding: 6, resource: { buffer: bDirtyBuf } },
      ],
    })

    // Interactive orbit & hotkeys for manual exploration of `?brickmap=1`.
    let dragging = false
    let lastX = 0
    let lastY = 0
    let orbitYaw = Math.atan2(camEye[2] - camTarget[2], camEye[0] - camTarget[0])
    let orbitPitch = 0.12
    let orbitDist = Math.hypot(camEye[0] - camTarget[0], camEye[1] - camTarget[1], camEye[2] - camTarget[2])
    let blastSeq = 0

    const syncOrbit = () => {
      camEye = [
        camTarget[0] + Math.cos(orbitYaw) * Math.cos(orbitPitch) * orbitDist,
        Math.max(4, camTarget[1] + Math.sin(orbitPitch) * orbitDist),
        camTarget[2] + Math.sin(orbitYaw) * Math.cos(orbitPitch) * orbitDist,
      ]
    }

    canvas.addEventListener('pointerdown', (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY })
    window.addEventListener('pointerup', () => { dragging = false })
    window.addEventListener('pointermove', (e) => {
      if (!dragging) return
      orbitYaw += (e.clientX - lastX) * 0.006
      orbitPitch = Math.max(-0.2, Math.min(1.2, orbitPitch + (e.clientY - lastY) * 0.006))
      lastX = e.clientX
      lastY = e.clientY
      syncOrbit()
    })
    canvas.addEventListener('wheel', (e) => {
      orbitDist = Math.max(35, Math.min(340, orbitDist * (1 + e.deltaY * 0.001)))
      syncOrbit()
    }, { passive: true })
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyB') {
        const targets: readonly [number, number, number][] = [[128, 26, 68], [154, 48, 70], [104, 64, 65], [192, 34, 70]]
        const t = targets[blastSeq++ % targets.length]
        void applyBlast(t[0], t[1], t[2], 18, 1498 + blastSeq)
      } else if (e.code === 'KeyR') {
        void resetBlock()
      } else if (e.code === 'KeyM') {
        lodMode = (lodMode + 1) % 4
        updateHud()
      } else if (e.code === 'KeyT') {
        renderMode = renderMode === 0 ? 1 : 0
        updateHud()
      } else if (e.code === 'KeyP') {
        attrMode = attrMode === 0 ? 1 : 0
        updateHud()
      }
    })

    updateHud()
    await renderOnce(canvas.clientWidth || 1280, canvas.clientHeight || 720)
    resolveReady()

    if (!pausedLoop) {
      let drawing = false
      const tick = () => {
        if (!pausedLoop && !drawing) {
          drawing = true
          void renderOnce(canvas.clientWidth || 1280, canvas.clientHeight || 720).finally(() => {
            drawing = false
          })
        }
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }
  } catch (err) {
    hud.textContent = `#1498 Brickmap Spike error:\n${String(err)}`
    rejectReady(err)
    throw err
  }
}
