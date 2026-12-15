// Phase 6 (#1768): Opt-in GI & Secondary-Ray Acceleration Orchestrator for the Paged SBV Renderer.
//
// Coordinates:
//   1. `NaadfBrickAccel` (6-axis asymmetric empty-space brick acceleration built from paged L0 bricks)
//   2. `WavefrontSecondaryRays` (256-bin direction+tile sorted secondary rays)
//   3. `SharcRadianceCache` (32-bit WebGPU SHaRC + Split Radiance Cascades)
//   4. Shared destruction/edit-region ring feeding both SHaRC cache eviction and ReSTIR Frame-0 invalidation.
//
// Preserves `min` / `med` / `phone` budgets unconditionally (0 B VRAM and 0 pipelines compiled unless
// opted in on desktop `high` / `ultra`) and cleans up all GPU allocations on `destroy()` / Studio teardown.
import { createComputePipeline } from './pipeline-registry.ts'
import { type Phase6GiQueryOverrides, type Phase6GiSpec, type QualityTier, phase6GiSpecFor } from './perf-mode.ts'
import { NAADF_BRICKS_PER_CASCADE, NAADF_COMMON_WGSL, NAADF_DIM_X, NAADF_DIM_Y, NAADF_DIM_Z, NaadfBrickAccel } from './secondary-accel.ts'
import { RAY_KIND_DIFFUSE, type SecondaryRayKind, WavefrontSecondaryRays } from './secondary-rays.ts'
import { SHARC_MAX_EDIT_BOXES, type SharcEditRegion, SharcRadianceCache } from './sharc-gi.ts'
import { treeCommonWgsl } from './march-trace/common.ts'
import { GLOBALS } from './march/wgsl-lib.ts'
import type { World } from './world.ts'

export interface Phase6GiOptions {
  readonly tier: QualityTier
  readonly phone?: boolean
  readonly overrides?: Phase6GiQueryOverrides | boolean
  readonly maxSize?: readonly [number, number]
  readonly world?: World
}

export interface Phase6GiDispatchInput {
  readonly depth: GPUTextureView
  readonly normal: GPUTextureView
  readonly albedo: GPUTextureView
  readonly material: GPUTextureView
  /** Optional `march.beamBind0` (`g`, `pool`, `top`) to extract live L0 paged bricks directly on GPU. */
  readonly worldBindGroup?: GPUBindGroup
  /** Optional explicit brick occupancy (`vec2u[131072]`) + RGB565 color (`u32[131072]`) buffers for standalone/test harnesses. */
  readonly brickOccBuffer?: GPUBuffer
  readonly brickColorBuffer?: GPUBuffer
  readonly renderSize: readonly [number, number]
  readonly camera: {
    readonly eyeWorld: readonly [number, number, number]
    readonly forward: readonly [number, number, number]
    readonly right: readonly [number, number, number]
    readonly up: readonly [number, number, number]
    readonly tanHalf: number
    readonly aspect: number
    readonly near?: number
    readonly far?: number
  }
  readonly anchorCells?: readonly [number, number, number]
  readonly sunDir: readonly [number, number, number]
  readonly sunIrradiance: readonly [number, number, number]
  readonly skyZenith: readonly [number, number, number]
  readonly skyHorizon: readonly [number, number, number]
  readonly rayKind?: SecondaryRayKind
  readonly frameIndex?: number
  readonly dt?: number
  readonly reset?: boolean
}

export interface Phase6GiStats {
  readonly active: boolean
  readonly spec: Phase6GiSpec
  readonly naadf: ReturnType<NaadfBrickAccel['stats']> | null
  readonly rays: ReturnType<WavefrontSecondaryRays['stats']> | null
  readonly sharc: ReturnType<SharcRadianceCache['stats']> | null
  readonly pendingEditRegions: number
  readonly brickExtracts: number
  readonly destroyed: boolean
}

function buildExtractPagedBricksWgsl(world: World): string {
  return /* wgsl */ `
${GLOBALS}
${NAADF_COMMON_WGSL}

struct ExtractParams {
  // xyz: snapped world-brick origin (in 4-cell brick units) minus anchor/4, w: level (0)
  originBrickRel: vec4i,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;

@group(1) @binding(0) var<uniform> ep: ExtractParams;
@group(1) @binding(1) var<storage, read_write> outOcc: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> outColor: array<u32>;

${treeCommonWgsl(world)}

// Extracts 64-bit brick occupancy (occ_lo, occ_hi) and representative RGB565+emissive color directly
// from the live L0 64-tree / paged SBV pool into the 64x32x64 NAADF & SHaRC brick window.
@compute @workgroup_size(4, 4, 4)
fn cs_extract_paged_bricks(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid >= NAADF_DIM)) { return; }
  let outIdx = naadfIndex(gid, 0u);
  if (g.levels == 0u) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let lv = g.level[0];
  let bWorldRel = ep.originBrickRel.xyz + vec3i(gid);
  let cellRel = vec3f(bWorldRel * 4) + vec3f(2.0);
  let q = (cellRel - lv.boxMin) * lv.scale;
  let c = vec3i(floor(q));
  if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize))) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let kSec = c >> vec3u(6u);
  let lg = levelGrid(0u);
  let w = wrapSec(vec3u(kSec), lv.wrap, lg);
  let base = levelBase(0u);
  let entry = top[base + w.x + lg.x * (w.z + lg.z * w.y)];
  if (entry == UNREADY) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  if ((entry & UNIFORM) != 0u) {
    let kind = entry & 0xffffu;
    let st = kind & 15u;
    if (st == 0u || st == 11u) {
      outOcc[outIdx] = vec2u(0u, 0u);
      outColor[outIdx] = 0u;
    } else {
      outOcc[outIdx] = vec2u(0xffffffffu, 0xffffffffu);
      outColor[outIdx] = 0x7befu;
    }
    return;
  }
  let rootLo = pool[entry];
  let rootHi = pool[entry + 1u];
  let rootChild = entry + (pool[entry + 2u] & 0xfffffu);
  let kMid = c >> vec3u(4u);
  let mc = vec3u(kMid) & vec3u(3u);
  let mBit = mc.x + 4u * mc.z + 16u * mc.y;
  if (!has(rootLo, rootHi, mBit)) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let midNode = rootChild + 4u * before(rootLo, rootHi, mBit);
  let midInfo = pool[midNode + 3u];
  if ((midInfo & UNIFORM) != 0u) {
    let st = midInfo & 15u;
    if (st == 0u || st == 11u) {
      outOcc[outIdx] = vec2u(0u, 0u);
      outColor[outIdx] = 0u;
    } else {
      outOcc[outIdx] = vec2u(0xffffffffu, 0xffffffffu);
      outColor[outIdx] = 0x7befu;
    }
    return;
  }
  let midLo = pool[midNode];
  let midHi = pool[midNode + 1u];
  let midChild = entry + (pool[midNode + 2u] & 0xfffffu);
  let kLeaf = c >> vec3u(2u);
  let lc = vec3u(kLeaf) & vec3u(3u);
  let lBit = lc.x + 4u * lc.z + 16u * lc.y;
  if (!has(midLo, midHi, lBit)) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let lNode = leafNode(entry, midChild, before(midLo, midHi, lBit));
  let lInfo = pool[lNode + 3u];
  if ((lInfo & UNIFORM) != 0u) {
    let st = lInfo & 15u;
    if (st == 0u || st == 11u) {
      outOcc[outIdx] = vec2u(0u, 0u);
      outColor[outIdx] = 0u;
    } else {
      outOcc[outIdx] = vec2u(0xffffffffu, 0xffffffffu);
      outColor[outIdx] = 0x7befu;
    }
    return;
  }
  let lo = pool[lNode];
  let hi = pool[lNode + 1u];
  outOcc[outIdx] = vec2u(lo, hi);
  // Extract representative RGB565 + emissive from the paged brick mip_attr (word +4) when pagedCore is active.
  ${world.options.pagedCore
    ? `let attr = pool[lNode + 4u];
  let rgb565 = attr & 0xffffu;
  let emi = (attr >> 27u) & 7u;
  outColor[outIdx] = select(0x7befu, rgb565 | (emi << 16u), attr != 0u);`
    : `outColor[outIdx] = 0x7befu;`}
}
`
}

export class Phase6GiController {
  private readonly device: GPUDevice
  private readonly maxSize: readonly [number, number]
  private readonly world?: World
  private spec: Phase6GiSpec
  private naadf: NaadfBrickAccel | null = null
  private rays: WavefrontSecondaryRays | null = null
  private sharc: SharcRadianceCache | null = null
  private ownedOccBuf: GPUBuffer | null = null
  private ownedColorBuf: GPUBuffer | null = null
  private extractParamsBuf: GPUBuffer | null = null
  private readonly extractParamsI32 = new Int32Array(new ArrayBuffer(16))
  private extractPipe: GPUComputePipeline | null = null
  private extractBg1: GPUBindGroup | null = null
  private readonly pendingEdits: SharcEditRegion[] = []
  private lastOriginBrick: [number, number, number] | null = null
  private brickExtracts = 0
  private destroyed = false

  constructor(device: GPUDevice, options: Phase6GiOptions) {
    this.device = device
    this.maxSize = options.maxSize ?? [960, 540]
    this.world = options.world
    this.spec = phase6GiSpecFor(options.tier, Boolean(options.phone), options.overrides)
    this.syncAllocations()
  }

  get activeSpec(): Phase6GiSpec { return this.spec }
  get isActive(): boolean {
    return !this.destroyed && (this.spec.sharcGi || this.spec.wavefrontRaySort || this.spec.naadfAccel)
  }
  get giView(): GPUTextureView | null {
    return this.sharc?.outputView ?? this.rays?.outputView ?? null
  }

  /** Dynamically updates graphics tier / comparison flags; releases heavy GPU buffers immediately on downgrade. */
  setTier(tier: QualityTier, phone = false, overrides?: Phase6GiQueryOverrides | boolean): Phase6GiSpec {
    if (this.destroyed) return this.spec
    const next = phase6GiSpecFor(tier, phone, overrides)
    const changed =
      next.naadfAccel !== this.spec.naadfAccel
      || next.naadfCascades !== this.spec.naadfCascades
      || next.wavefrontRaySort !== this.spec.wavefrontRaySort
      || next.sharcGi !== this.spec.sharcGi
      || next.sharcCapacity !== this.spec.sharcCapacity
    this.spec = next
    if (changed) {
      this.releaseGpuPasses()
      this.syncAllocations()
    }
    return this.spec
  }

  /** Registers a destruction / world-edit sphere (world cells) for immediate Frame-0 NAADF + SHaRC + ReSTIR invalidation. */
  notifyEdit(centerWorld: readonly [number, number, number], radiusCells: number): void {
    if (this.destroyed) return
    if (this.pendingEdits.length >= SHARC_MAX_EDIT_BOXES) {
      this.pendingEdits.shift()
    }
    this.pendingEdits.push({
      centerWorld: [centerWorld[0], centerWorld[1], centerWorld[2]],
      radiusCells: Math.max(2, radiusCells),
    })
  }

  /** Peeks active edit regions for forwarding to `RestirDIPass.dispatch({ editRegions })`. */
  peekEditRegions(): readonly SharcEditRegion[] {
    return this.pendingEdits
  }

  /** Consumes and clears queued edit regions after all lighting passes (SHaRC + ReSTIR) have read them for this frame. */
  clearEditRegions(): void {
    this.pendingEdits.length = 0
  }

  reset(): void {
    this.sharc?.reset()
    this.lastOriginBrick = null
    this.pendingEdits.length = 0
  }

  private syncAllocations(): void {
    if (this.destroyed || !this.isActive) return
    if (this.spec.naadfAccel && !this.naadf) {
      this.naadf = new NaadfBrickAccel(this.device, { cascades: Math.max(1, this.spec.naadfCascades) })
    }
    if (this.spec.wavefrontRaySort && !this.rays) {
      this.rays = new WavefrontSecondaryRays(this.device, { maxSize: this.maxSize })
    }
    if (this.spec.sharcGi && !this.sharc) {
      this.sharc = new SharcRadianceCache(this.device, {
        capacity: this.spec.sharcCapacity,
        maxSize: this.maxSize,
      })
    }
    if (this.world && !this.ownedOccBuf) {
      this.ownedOccBuf = this.device.createBuffer({
        label: 'phase6-live-brick-occ',
        size: NAADF_BRICKS_PER_CASCADE * 8,
        usage: GPUBufferUsage.STORAGE,
      })
      this.ownedColorBuf = this.device.createBuffer({
        label: 'phase6-live-brick-color',
        size: NAADF_BRICKS_PER_CASCADE * 4,
        usage: GPUBufferUsage.STORAGE,
      })
      this.extractParamsBuf = this.device.createBuffer({
        label: 'phase6-extract-params',
        size: 16,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
      const worldBgl0 = this.device.createBindGroupLayout({
        label: 'phase6-extract-bgl0',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        ],
      })
      const outBgl1 = this.device.createBindGroupLayout({
        label: 'phase6-extract-bgl1',
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      const mod = this.device.createShaderModule({
        label: 'phase6-extract-paged-bricks',
        code: buildExtractPagedBricksWgsl(this.world),
      })
      this.extractPipe = createComputePipeline(this.device, {
        label: 'phase6-extract-paged-bricks',
        layout: this.device.createPipelineLayout({ bindGroupLayouts: [worldBgl0, outBgl1] }),
        compute: { module: mod, entryPoint: 'cs_extract_paged_bricks' },
      }, { warmPhase: 'lazy' })
      this.extractBg1 = this.device.createBindGroup({
        label: 'phase6-extract-bg1',
        layout: outBgl1,
        entries: [
          { binding: 0, resource: { buffer: this.extractParamsBuf } },
          { binding: 1, resource: { buffer: this.ownedOccBuf } },
          { binding: 2, resource: { buffer: this.ownedColorBuf } },
        ],
      })
    }
  }

  dispatch(encoder: GPUCommandEncoder, input: Phase6GiDispatchInput): GPUTextureView | null {
    if (this.destroyed || !this.isActive) return null

    const eyeW = input.camera.eyeWorld
    const ax = input.anchorCells ? Math.floor(input.anchorCells[0] / 64) * 64 : Math.floor(eyeW[0] / 64) * 64
    const ay = input.anchorCells ? Math.floor(input.anchorCells[1] / 64) * 64 : Math.floor(eyeW[1] / 64) * 64
    const az = input.anchorCells ? Math.floor(input.anchorCells[2] / 64) * 64 : Math.floor(eyeW[2] / 64) * 64

    // Snap brick window origin (in 4-cell bricks) to 4-brick increments centered around eye.
    const obx = Math.floor((eyeW[0] / 4 - NAADF_DIM_X * 0.5) / 4) * 4
    const oby = Math.floor((eyeW[1] / 4 - NAADF_DIM_Y * 0.5) / 4) * 4
    const obz = Math.floor((eyeW[2] / 4 - NAADF_DIM_Z * 0.5) / 4) * 4
    const gridOriginWorld: [number, number, number] = [obx * 4, oby * 4, obz * 4]

    const originMoved =
      !this.lastOriginBrick
      || this.lastOriginBrick[0] !== obx
      || this.lastOriginBrick[1] !== oby
      || this.lastOriginBrick[2] !== obz
    const needsBrickRefresh = originMoved || this.pendingEdits.length > 0 || Boolean(input.reset)

    const occBuf = input.brickOccBuffer ?? this.ownedOccBuf
    const colorBuf = input.brickColorBuffer ?? this.ownedColorBuf
    if (!occBuf || !colorBuf) return null

    if (!input.brickOccBuffer && input.worldBindGroup && this.extractPipe && this.extractBg1 && this.extractParamsBuf && needsBrickRefresh) {
      this.extractParamsI32[0] = (obx - ax / 4) | 0
      this.extractParamsI32[1] = (oby - ay / 4) | 0
      this.extractParamsI32[2] = (obz - az / 4) | 0
      this.extractParamsI32[3] = 0
      this.device.queue.writeBuffer(this.extractParamsBuf, 0, this.extractParamsI32)
      const p = encoder.beginComputePass({ label: 'phase6-extract-paged-bricks' })
      p.setPipeline(this.extractPipe)
      p.setBindGroup(0, input.worldBindGroup)
      p.setBindGroup(1, this.extractBg1)
      p.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 4), Math.ceil(NAADF_DIM_Y / 4), Math.ceil(NAADF_DIM_Z / 4))
      p.end()
      this.brickExtracts++
    }

    if (this.naadf && needsBrickRefresh) {
      this.naadf.build(encoder, occBuf, 0)
    }
    this.lastOriginBrick = [obx, oby, obz]

    const naadfBuf = this.naadf?.naadfBuffer ?? occBuf

    if (this.rays && !this.sharc) {
      return this.rays.dispatch(encoder, {
        depth: input.depth,
        normal: input.normal,
        material: input.material,
        brickOccBuffer: occBuf,
        naadfBuffer: naadfBuf,
        renderSize: input.renderSize,
        camera: {
          eyeRel: [eyeW[0] - ax, eyeW[1] - ay, eyeW[2] - az],
          forward: input.camera.forward,
          right: input.camera.right,
          up: input.camera.up,
          tanHalf: input.camera.tanHalf,
          aspect: input.camera.aspect,
          near: input.camera.near,
          far: input.camera.far,
        },
        gridOriginCells: [gridOriginWorld[0] - ax, gridOriginWorld[1] - ay, gridOriginWorld[2] - az],
        rayKind: input.rayKind ?? RAY_KIND_DIFFUSE,
        frameIndex: input.frameIndex,
        maxSteps: this.spec.maxSteps,
        useNaadf: Boolean(this.naadf),
        sunDir: input.sunDir,
        sorted: true,
      })
    }

    if (this.sharc) {
      return this.sharc.dispatch(encoder, {
        depth: input.depth,
        normal: input.normal,
        albedo: input.albedo,
        brickOccBuffer: occBuf,
        brickColorBuffer: colorBuf,
        naadfBuffer: naadfBuf,
        renderSize: input.renderSize,
        camera: input.camera,
        anchorCells: [ax, ay, az],
        gridOriginWorld,
        sunDir: input.sunDir,
        sunIrradiance: input.sunIrradiance,
        skyZenith: input.skyZenith,
        skyHorizon: input.skyHorizon,
        rSplitCells: this.spec.rSplitCells,
        spp: (this.spec.spp === 2 ? 2 : 1),
        maxSteps: this.spec.maxSteps,
        useNaadf: Boolean(this.naadf),
        enableSplitCascades: this.spec.splitRadianceCascades,
        frameIndex: input.frameIndex,
        dt: input.dt,
        editRegions: this.pendingEdits,
        reset: input.reset,
      })
    }

    return null
  }

  stats(): Phase6GiStats {
    return {
      active: this.isActive,
      spec: this.spec,
      naadf: this.naadf?.stats() ?? null,
      rays: this.rays?.stats() ?? null,
      sharc: this.sharc?.stats() ?? null,
      pendingEditRegions: this.pendingEdits.length,
      brickExtracts: this.brickExtracts,
      destroyed: this.destroyed,
    }
  }

  private releaseGpuPasses(): void {
    this.naadf?.destroy()
    this.naadf = null
    this.rays?.destroy()
    this.rays = null
    this.sharc?.destroy()
    this.sharc = null
    this.ownedOccBuf?.destroy()
    this.ownedOccBuf = null
    this.ownedColorBuf?.destroy()
    this.ownedColorBuf = null
    this.extractParamsBuf?.destroy()
    this.extractParamsBuf = null
    this.extractPipe = null
    this.extractBg1 = null
    this.lastOriginBrick = null
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.pendingEdits.length = 0
    this.releaseGpuPasses()
  }
}
