// QUARANTINED POST-V1 (#1875): Phase 6 (#1768) Opt-in GI & Secondary-Ray Acceleration Orchestrator.
//
// Frozen/quarantined for post-v1 per owner mandate: default v1 paths never import, allocate VRAM for,
// compile shaders/pipelines for, or couple `VoxelGI` to this controller. Retained strictly behind the
// explicit opt-in query/override gate (`?gi_phase6=1` / `overrides`) for post-v1 R&D and `phase6-gi-rays-gpu.mjs`.
//
// Coordinates:
//   1. `NaadfBrickAccel` (6-axis asymmetric empty-space brick acceleration built from paged L0/L2 bricks;
//      1 cascade on High, 2 cascades on Ultra)
//   2. `WavefrontSecondaryRays` (256-bin direction+tile sorted secondary rays — feeds SHaRC update on Ultra
//      or runs standalone for `?ray_sort=1` benchmarks)
//   3. `SharcRadianceCache` (32-bit WebGPU SHaRC + Split Radiance Cascades)
//   4. Shared destruction/edit-region ring feeding SHaRC cache eviction, NAADF rebuilds, and ReSTIR invalidation.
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
  /** Optional `march.beamBind0` (`g`, `pool`, `top`) to extract live L0/L2 paged bricks directly on GPU. */
  readonly worldBindGroup?: GPUBindGroup
  /** Optional explicit brick occupancy (`vec2u[131072 * cascades]`) + RGB565 color (`u32[131072 * cascades]`) buffers for standalone/test harnesses. */
  readonly brickOccBuffer?: GPUBuffer
  readonly brickColorBuffer?: GPUBuffer
  /** Optional explicit Cascade 0/1 world-cell origins for standalone tests using explicit brick buffers. */
  readonly gridOriginWorld?: readonly [number, number, number]
  readonly gridOriginC1World?: readonly [number, number, number]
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
  /** Optional pixel jitter offset `(jx, jy)`: full-res pixels when `fullRes` is set, else render-res pixels. */
  readonly jitter?: readonly [number, number]
  /** Optional full-resolution viewport `[w, h]` for exact odd-dimension UV matching with `gbuffer.ts`. */
  readonly fullRes?: readonly [number, number]
  readonly sunDir: readonly [number, number, number]
  readonly sunIrradiance: readonly [number, number, number]
  readonly skyZenith: readonly [number, number, number]
  readonly skyHorizon: readonly [number, number, number]
  readonly rayKind?: SecondaryRayKind
  readonly frameIndex?: number
  readonly dt?: number
  readonly forceRefresh?: boolean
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
  const isPaged = Boolean(world.options.pagedCore)
  return /* wgsl */ `
${GLOBALS}
${NAADF_COMMON_WGSL}

struct ExtractParams {
  // xyz: snapped world-brick origin (in this cascade's brick units) minus anchor/brickCells, w: brickCells (4 or 16)
  originBrickRel: vec4i,
  // x: cascadeIdx (0 or 1), y: targetLevel (0 for c0, 2 for c1), z/w: pad
  cascadeMeta: vec4u,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<storage, read> pool: array<u32>;
@group(0) @binding(2) var<storage, read> top: array<u32>;

@group(1) @binding(0) var<uniform> ep: ExtractParams;
@group(1) @binding(1) var<storage, read_write> outOcc: array<vec2u>;
@group(1) @binding(2) var<storage, read_write> outColor: array<u32>;

${treeCommonWgsl(world)}

fn packPagedBrickColor(attr: u32) -> u32 {
  if (attr == 0u) { return 0x7befu; }
  let rgb565 = attr & 0xffffu;
  let emi = (attr >> 27u) & 7u;
  return rgb565 | (emi << 16u);
}

fn packUniformKind(kind: u32) -> vec3u {
  let st = kind & 15u;
  if (st == 0u || st == 11u) {
    return vec3u(0u, 0u, 0u);
  }
  ${isPaged
    ? `let attr = pagedUniform(kind);
  if ((attr & 0x80000000u) != 0u) {
    return vec3u(0u, 0u, 0u);
  }
  return vec3u(0xffffffffu, 0xffffffffu, packPagedBrickColor(attr));`
    : `return vec3u(0xffffffffu, 0xffffffffu, 0x7befu);`}
}

// Extracts 64-bit brick occupancy (occ_lo, occ_hi) and representative RGB565+emissive color directly
// from the live L0/L2 64-tree / paged SBV pool into the 64x32x64 NAADF & SHaRC brick cascade window.
@compute @workgroup_size(4, 4, 4)
fn cs_extract_paged_bricks(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid >= NAADF_DIM)) { return; }
  let cascadeIdx = ep.cascadeMeta.x;
  let outIdx = naadfIndex(gid, cascadeIdx);
  if (g.levels == 0u) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let targetL = min(ep.cascadeMeta.y, g.levels - 1u);
  let lv = g.level[targetL];
  let brickCells = max(ep.originBrickRel.w, 4);
  let bWorldRel = ep.originBrickRel.xyz + vec3i(gid);
  let cellRel = vec3f(bWorldRel * brickCells) + vec3f(f32(brickCells) * 0.5);
  let q = (cellRel - lv.boxMin) * lv.scale;
  let c = vec3i(floor(q));
  if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize))) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  let kSec = c >> vec3u(6u);
  let lg = levelGrid(targetL);
  let w = wrapSec(vec3u(kSec), lv.wrap, lg);
  let base = levelBase(targetL);
  let entry = top[base + w.x + lg.x * (w.z + lg.z * w.y)];
  if (entry == 0u || entry == UNREADY) {
    outOcc[outIdx] = vec2u(0u, 0u);
    outColor[outIdx] = 0u;
    return;
  }
  if ((entry & UNIFORM) != 0u) {
    let packed = packUniformKind(entry & 0xffffu);
    outOcc[outIdx] = packed.xy;
    outColor[outIdx] = packed.z;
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
    let packed = packUniformKind(midInfo & 0xffffu);
    outOcc[outIdx] = packed.xy;
    outColor[outIdx] = packed.z;
    return;
  }
  let midLo = pool[midNode];
  let midHi = pool[midNode + 1u];
  let midChild = entry + (pool[midNode + 2u] & 0xfffffu);
  // If extracting a 16-cell coarse brick from L0 (single-level world fallback), the midNode's own
  // 64-bit mask represents the exact 4x4x4 occupancy of 4-cell leaves inside this 16-cell brick.
  let leafWorldCells = 4.0 / max(lv.scale, 1e-4);
  if (f32(brickCells) >= leafWorldCells * 3.5) {
    outOcc[outIdx] = vec2u(midLo, midHi);
    if (midLo == 0u && midHi == 0u) {
      outColor[outIdx] = 0u;
      return;
    }
    let firstNode = leafNode(entry, midChild, 0u);
    let fInfo = pool[firstNode + 3u];
    if ((fInfo & UNIFORM) != 0u) {
      let packed = packUniformKind(fInfo & 0xffffu);
      outColor[outIdx] = select(0x7befu, packed.z, packed.z != 0u);
    } else {
      ${isPaged
        ? `outColor[outIdx] = packPagedBrickColor(pool[firstNode + 4u]);`
        : `outColor[outIdx] = 0x7befu;`}
    }
    return;
  }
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
    ${isPaged
      ? `let directAttr = pool[lNode + 4u];
    let attr = select(pagedUniform(lInfo & 0xffffu), directAttr, directAttr != 0u);
    if (attr == 0u || ((attr >> 16u) & 15u) == 0u || (attr & 0x80000000u) != 0u) {
      outOcc[outIdx] = vec2u(0u, 0u);
      outColor[outIdx] = 0u;
    } else {
      outOcc[outIdx] = vec2u(0xffffffffu, 0xffffffffu);
      outColor[outIdx] = packPagedBrickColor(attr);
    }`
      : `let packed = packUniformKind(lInfo & 0xffffu);
    outOcc[outIdx] = packed.xy;
    outColor[outIdx] = packed.z;`}
    return;
  }
  let lo = pool[lNode];
  let hi = pool[lNode + 1u];
  ${isPaged
    ? `let mipAttr = pool[lNode + 4u];
  if (leafOpaque(lInfo)) {
    outOcc[outIdx] = vec2u(lo, hi);
    outColor[outIdx] = packPagedBrickColor(mipAttr);
    return;
  }
  // Mixed brick with translucent/glass cells: strip only individual translucent bits while preserving opaque cells!
  var opLo = 0u;
  var opHi = 0u;
  var repAttr = select(0u, mipAttr, (mipAttr & 0x80000000u) == 0u);
  var remLo = lo;
  while (remLo != 0u) {
    let bit = firstTrailingBit(remLo);
    remLo &= remLo - 1u;
    let ca = pagedAttr(lNode, bit);
    if (ca != 0u && ((ca >> 16u) & 15u) != 0u && (ca & 0x80000000u) == 0u) {
      opLo |= 1u << bit;
      if (repAttr == 0u) { repAttr = ca; }
    }
  }
  var remHi = hi;
  while (remHi != 0u) {
    let b = firstTrailingBit(remHi);
    remHi &= remHi - 1u;
    let ca = pagedAttr(lNode, b + 32u);
    if (ca != 0u && ((ca >> 16u) & 15u) != 0u && (ca & 0x80000000u) == 0u) {
      opHi |= 1u << b;
      if (repAttr == 0u) { repAttr = ca; }
    }
  }
  outOcc[outIdx] = vec2u(opLo, opHi);
  outColor[outIdx] = select(0u, packPagedBrickColor(repAttr), (opLo | opHi) != 0u);`
    : `outOcc[outIdx] = vec2u(lo, hi);
  outColor[outIdx] = 0x7befu;`}
}
`
}

/**
 * QUARANTINED POST-V1 (#1875): Experimental Phase 6 GI orchestrator.
 * Allocates 0 B VRAM and compiles 0 pipelines unless explicitly opted in via `options.overrides` (`?gi_phase6=1`)
 * on desktop `high` / `ultra`.
 */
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
  private extractParamsBuf0: GPUBuffer | null = null
  private extractParamsBuf1: GPUBuffer | null = null
  private readonly extractParamsRaw = new ArrayBuffer(32)
  private readonly extractParamsI32 = new Int32Array(this.extractParamsRaw)
  private readonly extractParamsU32 = new Uint32Array(this.extractParamsRaw)
  private extractPipe: GPUComputePipeline | null = null
  private extractBg1C0: GPUBindGroup | null = null
  private extractBg1C1: GPUBindGroup | null = null
  private readonly pendingEdits: SharcEditRegion[] = []
  private lastOriginBrickC0: [number, number, number] | null = null
  private lastOriginBrickC1: [number, number, number] | null = null
  private dirtyBrickWindow = true
  private autoFrameIndex = 0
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
  /** Active only when a GI-producing pass (SHaRC or standalone Wavefront secondary rays) is enabled. */
  get isActive(): boolean {
    return !this.destroyed && (this.spec.sharcGi || this.spec.wavefrontRaySort)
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

  /** Marks extracted brick occupancy & NAADF cascades dirty (called when L0/L2 sectors stream in or publish edits). */
  markDirty(): void {
    if (this.destroyed) return
    this.dirtyBrickWindow = true
  }

  /** Registers a destruction / world-edit sphere (world cells) for immediate Frame-0 NAADF + SHaRC invalidation. */
  notifyEdit(centerWorld: readonly [number, number, number], radiusCells: number): void {
    if (this.destroyed) return
    this.dirtyBrickWindow = true
    if (this.pendingEdits.length >= SHARC_MAX_EDIT_BOXES) {
      this.pendingEdits.shift()
    }
    this.pendingEdits.push({
      centerWorld: [centerWorld[0], centerWorld[1], centerWorld[2]],
      radiusCells: Math.max(2, radiusCells),
    })
  }

  /** Peeks active edit regions queued for this frame. */
  peekEditRegions(): readonly SharcEditRegion[] {
    return this.pendingEdits
  }

  /** Clears queued edit regions (also cleared automatically inside `dispatch()` once consumed). */
  clearEditRegions(): void {
    this.pendingEdits.length = 0
  }

  reset(): void {
    this.sharc?.reset()
    this.lastOriginBrickC0 = null
    this.lastOriginBrickC1 = null
    this.dirtyBrickWindow = true
    this.pendingEdits.length = 0
  }

  private syncAllocations(): void {
    if (this.destroyed || !this.isActive) return
    const cascades = Math.max(1, Math.min(2, this.spec.naadfCascades || 1))
    if (this.spec.naadfAccel && !this.naadf) {
      this.naadf = new NaadfBrickAccel(this.device, { cascades })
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
        size: cascades * NAADF_BRICKS_PER_CASCADE * 8,
        usage: GPUBufferUsage.STORAGE,
      })
      this.ownedColorBuf = this.device.createBuffer({
        label: 'phase6-live-brick-color',
        size: cascades * NAADF_BRICKS_PER_CASCADE * 4,
        usage: GPUBufferUsage.STORAGE,
      })
      this.extractParamsBuf0 = this.device.createBuffer({
        label: 'phase6-extract-params-c0',
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      })
      this.extractParamsBuf1 = cascades >= 2
        ? this.device.createBuffer({
            label: 'phase6-extract-params-c1',
            size: 32,
            usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
          })
        : null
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
      this.extractBg1C0 = this.device.createBindGroup({
        label: 'phase6-extract-bg1-c0',
        layout: outBgl1,
        entries: [
          { binding: 0, resource: { buffer: this.extractParamsBuf0 } },
          { binding: 1, resource: { buffer: this.ownedOccBuf } },
          { binding: 2, resource: { buffer: this.ownedColorBuf } },
        ],
      })
      this.extractBg1C1 = this.extractParamsBuf1
        ? this.device.createBindGroup({
            label: 'phase6-extract-bg1-c1',
            layout: outBgl1,
            entries: [
              { binding: 0, resource: { buffer: this.extractParamsBuf1 } },
              { binding: 1, resource: { buffer: this.ownedOccBuf } },
              { binding: 2, resource: { buffer: this.ownedColorBuf } },
            ],
          })
        : null
    }
  }

  dispatch(encoder: GPUCommandEncoder, input: Phase6GiDispatchInput): GPUTextureView | null {
    if (this.destroyed || !this.isActive) return null

    const eyeW = input.camera.eyeWorld
    const ax = input.anchorCells ? Math.floor(input.anchorCells[0] / 64) * 64 : Math.floor(eyeW[0] / 64) * 64
    const ay = input.anchorCells ? Math.floor(input.anchorCells[1] / 64) * 64 : Math.floor(eyeW[1] / 64) * 64
    const az = input.anchorCells ? Math.floor(input.anchorCells[2] / 64) * 64 : Math.floor(eyeW[2] / 64) * 64

    // Cascade 0: snap brick window origin (in 4-cell bricks) to 4-brick increments centered around eye.
    const obx0 = input.gridOriginWorld
      ? Math.floor(input.gridOriginWorld[0] / 4)
      : Math.floor((eyeW[0] / 4 - NAADF_DIM_X * 0.5) / 4) * 4
    const oby0 = input.gridOriginWorld
      ? Math.floor(input.gridOriginWorld[1] / 4)
      : Math.floor((eyeW[1] / 4 - NAADF_DIM_Y * 0.5) / 4) * 4
    const obz0 = input.gridOriginWorld
      ? Math.floor(input.gridOriginWorld[2] / 4)
      : Math.floor((eyeW[2] / 4 - NAADF_DIM_Z * 0.5) / 4) * 4
    const gridOriginWorld: [number, number, number] = [obx0 * 4, oby0 * 4, obz0 * 4]

    const occBuf = input.brickOccBuffer ?? this.ownedOccBuf
    const colorBuf = input.brickColorBuffer ?? this.ownedColorBuf
    if (!occBuf || !colorBuf) return null

    const hasCascade1Buffer = occBuf.size >= 2 * NAADF_BRICKS_PER_CASCADE * 8
      && colorBuf.size >= 2 * NAADF_BRICKS_PER_CASCADE * 4
    const useCascade1 = (this.spec.naadfCascades >= 2) && hasCascade1Buffer

    const obx1 = input.gridOriginC1World
      ? Math.floor(input.gridOriginC1World[0] / 16)
      : Math.floor((eyeW[0] / 16 - NAADF_DIM_X * 0.5) / 4) * 4
    const oby1 = input.gridOriginC1World
      ? Math.floor(input.gridOriginC1World[1] / 16)
      : Math.floor((eyeW[1] / 16 - NAADF_DIM_Y * 0.5) / 4) * 4
    const obz1 = input.gridOriginC1World
      ? Math.floor(input.gridOriginC1World[2] / 16)
      : Math.floor((eyeW[2] / 16 - NAADF_DIM_Z * 0.5) / 4) * 4
    const gridOriginC1World: [number, number, number] = [obx1 * 16, oby1 * 16, obz1 * 16]

    const originMovedC0 =
      !this.lastOriginBrickC0
      || this.lastOriginBrickC0[0] !== obx0
      || this.lastOriginBrickC0[1] !== oby0
      || this.lastOriginBrickC0[2] !== obz0
    const originMovedC1 =
      !this.lastOriginBrickC1
      || this.lastOriginBrickC1[0] !== obx1
      || this.lastOriginBrickC1[1] !== oby1
      || this.lastOriginBrickC1[2] !== obz1

    const forceRefresh = this.dirtyBrickWindow || this.pendingEdits.length > 0 || Boolean(input.forceRefresh || input.reset)
    const refreshC0 = originMovedC0 || forceRefresh
    const refreshC1 = useCascade1 && (originMovedC1 || forceRefresh)

    if (!input.brickOccBuffer && input.worldBindGroup && this.extractPipe && this.extractBg1C0 && this.extractParamsBuf0 && refreshC0) {
      this.extractParamsI32[0] = (obx0 - ax / 4) | 0
      this.extractParamsI32[1] = (oby0 - ay / 4) | 0
      this.extractParamsI32[2] = (obz0 - az / 4) | 0
      this.extractParamsI32[3] = 4
      this.extractParamsU32[4] = 0
      this.extractParamsU32[5] = 0
      this.extractParamsU32[6] = 0
      this.extractParamsU32[7] = 0
      this.device.queue.writeBuffer(this.extractParamsBuf0, 0, this.extractParamsRaw)
      const p = encoder.beginComputePass({ label: 'phase6-extract-paged-bricks-c0' })
      p.setPipeline(this.extractPipe)
      p.setBindGroup(0, input.worldBindGroup)
      p.setBindGroup(1, this.extractBg1C0)
      p.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 4), Math.ceil(NAADF_DIM_Y / 4), Math.ceil(NAADF_DIM_Z / 4))
      p.end()
      this.brickExtracts++
    }

    if (!input.brickOccBuffer && input.worldBindGroup && this.extractPipe && this.extractBg1C1 && this.extractParamsBuf1 && refreshC1) {
      this.extractParamsI32[0] = (obx1 - ax / 16) | 0
      this.extractParamsI32[1] = (oby1 - ay / 16) | 0
      this.extractParamsI32[2] = (obz1 - az / 16) | 0
      this.extractParamsI32[3] = 16
      this.extractParamsU32[4] = 1
      this.extractParamsU32[5] = 2
      this.extractParamsU32[6] = 0
      this.extractParamsU32[7] = 0
      this.device.queue.writeBuffer(this.extractParamsBuf1, 0, this.extractParamsRaw)
      const p = encoder.beginComputePass({ label: 'phase6-extract-paged-bricks-c1' })
      p.setPipeline(this.extractPipe)
      p.setBindGroup(0, input.worldBindGroup)
      p.setBindGroup(1, this.extractBg1C1)
      p.dispatchWorkgroups(Math.ceil(NAADF_DIM_X / 4), Math.ceil(NAADF_DIM_Y / 4), Math.ceil(NAADF_DIM_Z / 4))
      p.end()
      this.brickExtracts++
    }

    if (this.naadf && refreshC0) {
      this.naadf.build(encoder, occBuf, 0)
    }
    if (this.naadf && refreshC1 && this.naadf.stats().cascades >= 2) {
      this.naadf.build(encoder, occBuf, 1)
    }
    this.lastOriginBrickC0 = [obx0, oby0, obz0]
    if (useCascade1) this.lastOriginBrickC1 = [obx1, oby1, obz1]
    this.dirtyBrickWindow = false

    const naadfBuf = this.naadf?.naadfBuffer ?? occBuf
    const editsForFrame = this.pendingEdits.length ? this.pendingEdits.slice() : undefined
    const frameIdx = (input.frameIndex ?? this.autoFrameIndex++) >>> 0
    let outView: GPUTextureView | null = null

    if (this.sharc) {
      let sortedRays: { readonly raysBuffer: GPUBuffer; readonly dispatchArgsBuffer: GPUBuffer } | undefined
      if (this.rays) {
        this.rays.sortOnly(encoder, {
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
          jitter: input.jitter,
          fullRes: input.fullRes,
          normalBiasCells: 0.45,
          rayKind: input.rayKind ?? RAY_KIND_DIFFUSE,
          frameIndex: frameIdx,
        })
        sortedRays = {
          raysBuffer: this.rays.sortedRaysBuffer,
          dispatchArgsBuffer: this.rays.dispatchArgsBuffer,
        }
      }
      outView = this.sharc.dispatch(encoder, {
        depth: input.depth,
        normal: input.normal,
        albedo: input.albedo,
        brickOccBuffer: occBuf,
        brickColorBuffer: colorBuf,
        naadfBuffer: naadfBuf,
        renderSize: input.renderSize,
        camera: input.camera,
        anchorCells: [ax, ay, az],
        jitter: input.jitter,
        fullRes: input.fullRes,
        gridOriginWorld,
        ...(useCascade1 ? { gridOriginC1World, brickCellsC1: 16 } : {}),
        sunDir: input.sunDir,
        sunIrradiance: input.sunIrradiance,
        skyZenith: input.skyZenith,
        skyHorizon: input.skyHorizon,
        rSplitCells: this.spec.rSplitCells,
        spp: (this.spec.spp === 2 ? 2 : 1),
        maxSteps: this.spec.maxSteps,
        useNaadf: Boolean(this.naadf),
        enableSplitCascades: this.spec.splitRadianceCascades,
        frameIndex: frameIdx,
        dt: input.dt,
        editRegions: editsForFrame,
        sortedRays,
        reset: input.reset,
      })
    } else if (this.rays) {
      outView = this.rays.dispatch(encoder, {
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
        jitter: input.jitter,
        fullRes: input.fullRes,
        gridOriginCells: [gridOriginWorld[0] - ax, gridOriginWorld[1] - ay, gridOriginWorld[2] - az],
        rayKind: input.rayKind ?? RAY_KIND_DIFFUSE,
        frameIndex: frameIdx,
        maxSteps: this.spec.maxSteps,
        useNaadf: Boolean(this.naadf),
        sunDir: input.sunDir,
        sorted: true,
      })
    }

    if (outView) {
      this.pendingEdits.length = 0
    }
    return outView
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
    this.extractParamsBuf0?.destroy()
    this.extractParamsBuf0 = null
    this.extractParamsBuf1?.destroy()
    this.extractParamsBuf1 = null
    this.extractPipe = null
    this.extractBg1C0 = null
    this.extractBg1C1 = null
    this.lastOriginBrickC0 = null
    this.lastOriginBrickC1 = null
    this.dirtyBrickWindow = true
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.pendingEdits.length = 0
    this.releaseGpuPasses()
  }
}
