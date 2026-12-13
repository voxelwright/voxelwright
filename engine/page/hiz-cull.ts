// Reversed-Z Hierarchical-Z (Hi-Z) Depth Pyramid & GPU Frustum/Occlusion Culling utilities (#1495).
//
// Builds a conservative power-of-two `r32float` min-depth mip chain from the unified infinite reversed-Z
// `depth32float` scene buffer (`1.0` = near, `0.0` = far/sky, `ndc.z = NEAR / d`).
//
// Conservatism proof for Reversed-Z:
//   - Smaller depth = farther from camera.
//   - Each Hi-Z texel stores the MINIMUM reversed-Z depth across its exact covered pixel rectangle.
//   - Mip 0 handles non-power-of-two viewports conservatively by covering
//     `[floor(x * viewW / hizW) .. min(viewW - 1, ceil((x + 1) * viewW / hizW) - 1)]`,
//     so every straddled source pixel is included in both neighbouring texels' min.
//   - Mips 1..N are exact power-of-two 2x2 min reductions down to 1x1.
//   - An AABB whose nearest corner has `objMaxZ` (largest reversed-Z) is strictly occluded iff
//     `objMaxZ * bias + eps < occMinZ`, where `occMinZ` is the min over the 2x2 mip texels covering
//     the projected, jitter-padded screen footprint. Any AABB touching/crossing the near plane is
//     conservatively kept visible.
//
// Baseline WebGPU only: no bindless descriptor indexing, no required subgroups, `r32float` write-only
// storage textures + unfilterable `textureLoad`, zero steady-state heap or bind-group allocations.

import { NEAR } from '../probe/gpu.ts'

/** Maximum Hi-Z mip-0 dimensions (width x height); 512x256 r32float mip chain uses ~699 KB VRAM. */
export const HIZ_MAX_WIDTH = 512
export const HIZ_MAX_HEIGHT = 256

export interface HiZDims {
  readonly width: number
  readonly height: number
  readonly mipCount: number
}

function prevPow2(n: number): number {
  let p = 1
  while ((p << 1) <= n) p <<= 1
  return p
}

/**
 * Computes conservative power-of-two Hi-Z mip-0 dimensions for an active viewport `[viewW, viewH]`.
 * Caps width/height so mip-0 stays compact (~0.7 MB desktop, ~0.18 MB phone) while each mip-0 texel
 * covers at most a small 2x2..4x4 pixel footprint (and every higher mip is an exact 2x2 reduction).
 */
export function computeHiZDims(
  viewW: number,
  viewH: number,
  maxW = HIZ_MAX_WIDTH,
  maxH = HIZ_MAX_HEIGHT,
): HiZDims {
  const halfW = Math.max(1, Math.ceil(Math.max(1, Math.floor(viewW)) / 2))
  const halfH = Math.max(1, Math.ceil(Math.max(1, Math.floor(viewH)) / 2))
  const width = Math.min(maxW, prevPow2(halfW))
  const height = Math.min(maxH, prevPow2(halfH))
  const mipCount = Math.floor(Math.log2(Math.max(width, height))) + 1
  return { width, height, mipCount }
}

/**
 * Shared WGSL 6-plane frustum (sphere + tight AABB p-vertex) and conservative Reversed-Z Hi-Z occlusion
 * helpers embedded in compute culling shaders (`pieces.ts` and `husk-street.ts`).
 */
export const HIZ_OCCLUSION_WGSL = /* wgsl */ `
fn hizTestFrustum6(
  center: vec3f,
  radius: f32,
  bMin: vec3f,
  bMax: vec3f,
  planes: array<vec4f, 6>,
) -> bool {
  for (var i = 0u; i < 6u; i++) {
    let pl = planes[i];
    if (dot(pl.xyz, center) + pl.w < -radius) {
      return false;
    }
  }
  for (var i = 0u; i < 6u; i++) {
    let pl = planes[i];
    let pVertex = select(bMin, bMax, pl.xyz >= vec3f(0.0));
    if (dot(pl.xyz, pVertex) + pl.w < 0.0) {
      return false;
    }
  }
  return true;
}

// Conservative Reversed-Z Hi-Z occlusion test against an r32float min-depth mip pyramid.
// Returns true if the AABB may be visible, false only when strictly behind every covered Hi-Z texel.
fn hizTestAabbVisible(
  bMin: vec3f,
  bMax: vec3f,
  vp: mat4x4f,
  hizSize: vec2u,
  maxMip: u32,
  hizTex: texture_2d<f32>,
) -> bool {
  var uvMin = vec2f(1e9, 1e9);
  var uvMax = vec2f(-1e9, -1e9);
  var maxZ = 0.0;

  for (var i = 0u; i < 8u; i++) {
    let cx = select(bMin.x, bMax.x, (i & 1u) != 0u);
    let cy = select(bMin.y, bMax.y, (i & 2u) != 0u);
    let cz = select(bMin.z, bMax.z, (i & 4u) != 0u);
    let clip = vp * vec4f(cx, cy, cz, 1.0);
    // Conservative guard: any corner near or behind the near clip plane skips Hi-Z culling.
    if (clip.w <= ${NEAR.toFixed(1)} * 1.05) {
      return true;
    }
    let invW = 1.0 / clip.w;
    let ndc = clip.xyz * invW;
    let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    uvMin = min(uvMin, uv);
    uvMax = max(uvMax, uv);
    maxZ = max(maxZ, ndc.z);
  }

  // Clamp projected footprint to screen; if completely off-screen, let frustum cull handle it.
  let cMin = clamp(uvMin, vec2f(0.0), vec2f(1.0));
  let cMax = clamp(uvMax, vec2f(0.0), vec2f(1.0));
  if (cMax.x < cMin.x || cMax.y < cMin.y) {
    return true;
  }

  let dimsF = vec2f(f32(hizSize.x), f32(hizSize.y));
  let maxCoord0 = vec2i(i32(hizSize.x) - 1, i32(hizSize.y) - 1);
  // Pad by 1 mip-0 texel on all sides to stay conservative under Halton sub-pixel jitter and rounding.
  let t0 = clamp(vec2i(floor(cMin * dimsF)) - vec2i(1), vec2i(0), maxCoord0);
  let t1 = clamp(vec2i(floor(cMax * dimsF)) + vec2i(1), vec2i(0), maxCoord0);

  let span = max(t1.x - t0.x + 1, t1.y - t0.y + 1);
  var mip = 0u;
  if (span > 1) {
    mip = min(maxMip, u32(ceil(log2(f32(span)))));
  }

  let mipDim = vec2i(i32(max(1u, hizSize.x >> mip)), i32(max(1u, hizSize.y >> mip)));
  let p0 = clamp(t0 >> vec2u(mip), vec2i(0), mipDim - vec2i(1));
  let p1 = clamp(t1 >> vec2u(mip), vec2i(0), mipDim - vec2i(1));

  let z00 = textureLoad(hizTex, vec2i(p0.x, p0.y), i32(mip)).r;
  let z10 = textureLoad(hizTex, vec2i(p1.x, p0.y), i32(mip)).r;
  let z01 = textureLoad(hizTex, vec2i(p0.x, p1.y), i32(mip)).r;
  let z11 = textureLoad(hizTex, vec2i(p1.x, p1.y), i32(mip)).r;
  let occMinZ = min(min(z00, z10), min(z01, z11));

  // Reversed-Z: larger Z is closer. Bias objMaxZ slightly closer so ground/wall contacts never self-occlude.
  // If any texel sees sky (occMinZ == 0.0), maxZ * 1.005 + 1e-5 < 0.0 is false -> stays visible.
  return (maxZ * 1.005 + 1e-5) >= occMinZ;
}
`

/** WGSL shaders for building the Reversed-Z Hi-Z min-depth mip pyramid (`cs_hiz_base` + `cs_hiz_mip`). */
export const HIZ_BUILD_WGSL = /* wgsl */ `
struct HiZBuildU {
  // x: srcW, y: srcH, z: dstW, w: dstH
  dims: vec4u,
}

@group(0) @binding(0) var<uniform> u: HiZBuildU;
@group(0) @binding(1) var srcDepth: texture_depth_2d;
@group(0) @binding(2) var dstMip: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_hiz_base(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.dims.z || gid.y >= u.dims.w) {
    return;
  }
  let srcW = u.dims.x;
  let srcH = u.dims.y;
  let dstW = u.dims.z;
  let dstH = u.dims.w;

  // Exact conservative integer pixel interval covering this mip-0 texel (including straddled pixels).
  let x0 = (gid.x * srcW) / dstW;
  let x1 = min(srcW - 1u, ((gid.x + 1u) * srcW + dstW - 1u) / dstW - 1u);
  let y0 = (gid.y * srcH) / dstH;
  let y1 = min(srcH - 1u, ((gid.y + 1u) * srcH + dstH - 1u) / dstH - 1u);

  var minZ = 1.0;
  for (var py = y0; py <= y1; py++) {
    for (var px = x0; px <= x1; px++) {
      let d = textureLoad(srcDepth, vec2i(i32(px), i32(py)), 0);
      minZ = min(minZ, d);
    }
  }
  textureStore(dstMip, vec2i(i32(gid.x), i32(gid.y)), vec4f(minZ, 0.0, 0.0, 0.0));
}
`

export const HIZ_MIP_WGSL = /* wgsl */ `
struct HiZMipU {
  // x: srcW, y: srcH, z: dstW, w: dstH
  dims: vec4u,
}

@group(0) @binding(0) var<uniform> u: HiZMipU;
@group(0) @binding(1) var srcMip: texture_2d<f32>;
@group(0) @binding(2) var dstMip: texture_storage_2d<r32float, write>;

@compute @workgroup_size(8, 8, 1)
fn cs_hiz_mip(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.dims.z || gid.y >= u.dims.w) {
    return;
  }
  let maxSrc = vec2i(i32(u.dims.x) - 1, i32(u.dims.y) - 1);
  let base = vec2i(i32(gid.x * 2u), i32(gid.y * 2u));
  let p00 = min(base, maxSrc);
  let p10 = min(base + vec2i(1, 0), maxSrc);
  let p01 = min(base + vec2i(0, 1), maxSrc);
  let p11 = min(base + vec2i(1, 1), maxSrc);

  let z00 = textureLoad(srcMip, p00, 0).r;
  let z10 = textureLoad(srcMip, p10, 0).r;
  let z01 = textureLoad(srcMip, p01, 0).r;
  let z11 = textureLoad(srcMip, p11, 0).r;
  let minZ = min(min(z00, z10), min(z01, z11));
  textureStore(dstMip, vec2i(i32(gid.x), i32(gid.y)), vec4f(minZ, 0.0, 0.0, 0.0));
}
`

/** Snapshot of an active Hi-Z pyramid bound by GPU compute cullers. */
export interface HiZSnapshot {
  readonly view: GPUTextureView
  readonly width: number
  readonly height: number
  readonly maxMip: number
  /** Incremented whenever the backing texture is recreated (for bind-group cache invalidation). */
  readonly version: number
}

export interface HiZPyramid {
  /** Resolves once the async Hi-Z compute pipelines are compiled. */
  warm(): Promise<void>
  /** Ensures pyramid allocation matches `[viewW, viewH]` and builds all mips from `depthView` on `encoder`. */
  build(encoder: GPUCommandEncoder, depthView: GPUTextureView, viewW: number, viewH: number): HiZSnapshot | null
  /** Latest built pyramid snapshot (or null before first build / after destroy). */
  current(): HiZSnapshot | null
  /** 1x1 zero-filled fallback `r32float` view for bind groups when Hi-Z occlusion is inactive. */
  readonly dummyView: GPUTextureView
  /** True after `destroy()`. */
  readonly destroyed: boolean
  /** Releases all GPU textures and buffers owned by this pyramid. */
  destroy(): void
}

/**
 * Creates a reusable Reversed-Z Hi-Z min-depth pyramid builder.
 * Compiles compute pipelines asynchronously (zero main-thread stall) and incurs zero steady-state
 * heap or bind-group allocations across frames once the viewport settles.
 */
export function createHiZPyramid(
  device: GPUDevice,
  opts: { readonly maxWidth?: number; readonly maxHeight?: number } = {},
): HiZPyramid {
  const maxW = opts.maxWidth ?? HIZ_MAX_WIDTH
  const maxH = opts.maxHeight ?? HIZ_MAX_HEIGHT

  const baseBgl = device.createBindGroupLayout({
    label: 'hiz-base-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })
  const mipBgl = device.createBindGroupLayout({
    label: 'hiz-mip-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 16 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })

  const baseMod = device.createShaderModule({ label: 'hiz-build-base', code: HIZ_BUILD_WGSL })
  const mipMod = device.createShaderModule({ label: 'hiz-build-mip', code: HIZ_MIP_WGSL })
  const basePl = device.createPipelineLayout({ label: 'hiz-base-pl', bindGroupLayouts: [baseBgl] })
  const mipPl = device.createPipelineLayout({ label: 'hiz-mip-pl', bindGroupLayouts: [mipBgl] })

  let basePipe: GPUComputePipeline | null = null
  let mipPipe: GPUComputePipeline | null = null
  let warmError: string | null = null
  let warmPromise: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (basePipe && mipPipe) return Promise.resolve()
    if (warmPromise) return warmPromise
    const mk = device.createComputePipelineAsync
      ? (d: GPUComputePipelineDescriptor) => device.createComputePipelineAsync(d)
      : (d: GPUComputePipelineDescriptor) => Promise.resolve(device.createComputePipeline(d))
    warmPromise = Promise.all([
      mk({ label: 'hiz-base-pipe', layout: basePl, compute: { module: baseMod, entryPoint: 'cs_hiz_base' } }),
      mk({ label: 'hiz-mip-pipe', layout: mipPl, compute: { module: mipMod, entryPoint: 'cs_hiz_mip' } }),
    ]).then(([bp, mp]) => {
      if (!dead) { basePipe = bp; mipPipe = mp }
    }, (err: unknown) => {
      warmError = err instanceof Error ? err.message : String(err)
      throw err instanceof Error ? err : new Error(warmError)
    })
    return warmPromise
  }
  void warm().catch(() => {})

  // 1x1 zero-filled fallback r32float texture (depth 0 = sky => never falsely occludes).
  const dummyTex = device.createTexture({
    label: 'hiz-dummy',
    size: [1, 1],
    format: 'r32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummyTex }, new Float32Array([0]), { bytesPerRow: 4 }, [1, 1])
  const dummyView = dummyTex.createView()

  // One small uniform buffer per mip level (max 12 mips = 192 B total) so every dispatch reads its own dims.
  const MAX_MIPS = 12
  const mipUniforms: GPUBuffer[] = []
  for (let i = 0; i < MAX_MIPS; i++) {
    mipUniforms.push(device.createBuffer({
      label: `hiz-u-${i}`,
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }))
  }
  const uScratch = new Uint32Array(4)

  let hizTex: GPUTexture | null = null
  let fullView: GPUTextureView | null = null
  let mipViews: GPUTextureView[] = []
  let mipBindGroups: GPUBindGroup[] = []
  let cachedBaseDepthView: GPUTextureView | null = null
  let cachedBaseBindGroup: GPUBindGroup | null = null
  let curW = 0
  let curH = 0
  let curMips = 0
  let lastSrcW = 0
  let lastSrcH = 0
  let version = 0
  let dead = false

  const snapshot: { view: GPUTextureView; width: number; height: number; maxMip: number; version: number } = {
    view: dummyView,
    width: 1,
    height: 1,
    maxMip: 0,
    version: 0,
  }
  let builtOnce = false

  function ensureSize(viewW: number, viewH: number): boolean {
    const dims = computeHiZDims(viewW, viewH, maxW, maxH)
    if (hizTex && dims.width === curW && dims.height === curH && dims.mipCount === curMips) {
      return false
    }
    if (hizTex) {
      const old = hizTex
      const done = device.queue.onSubmittedWorkDone?.()
      if (done) void done.then(() => { try { old.destroy() } catch { /* ignore */ } }, () => { try { old.destroy() } catch { /* ignore */ } })
      else { try { old.destroy() } catch { /* ignore */ } }
    }
    curW = dims.width
    curH = dims.height
    curMips = Math.min(dims.mipCount, MAX_MIPS)
    version++
    hizTex = device.createTexture({
      label: `hiz-pyramid-${curW}x${curH}`,
      size: [curW, curH],
      mipLevelCount: curMips,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    })
    fullView = hizTex.createView({ baseMipLevel: 0, mipLevelCount: curMips })
    mipViews = new Array(curMips)
    for (let m = 0; m < curMips; m++) {
      mipViews[m] = hizTex.createView({ baseMipLevel: m, mipLevelCount: 1 })
    }
    mipBindGroups = new Array(Math.max(0, curMips - 1))
    let sw = curW
    let sh = curH
    for (let m = 1; m < curMips; m++) {
      const dw = Math.max(1, sw >> 1)
      const dh = Math.max(1, sh >> 1)
      uScratch[0] = sw
      uScratch[1] = sh
      uScratch[2] = dw
      uScratch[3] = dh
      device.queue.writeBuffer(mipUniforms[m], 0, uScratch)
      mipBindGroups[m - 1] = device.createBindGroup({
        label: `hiz-mip-bg-${m}`,
        layout: mipBgl,
        entries: [
          { binding: 0, resource: { buffer: mipUniforms[m] } },
          { binding: 1, resource: mipViews[m - 1] },
          { binding: 2, resource: mipViews[m] },
        ],
      })
      sw = dw
      sh = dh
    }
    cachedBaseDepthView = null
    cachedBaseBindGroup = null
    lastSrcW = 0
    lastSrcH = 0
    snapshot.view = fullView
    snapshot.width = curW
    snapshot.height = curH
    snapshot.maxMip = curMips - 1
    snapshot.version = version
    return true
  }

  return {
    warm,
    get dummyView() { return dummyView },
    get destroyed() { return dead },
    current() {
      return !dead && builtOnce && fullView ? snapshot : null
    },
    build(encoder, depthView, viewW, viewH) {
      if (dead || !basePipe || !mipPipe) return null
      const sw = Math.max(1, Math.floor(viewW))
      const sh = Math.max(1, Math.floor(viewH))
      ensureSize(sw, sh)
      if (!hizTex || !fullView) return null

      if (sw !== lastSrcW || sh !== lastSrcH) {
        uScratch[0] = sw
        uScratch[1] = sh
        uScratch[2] = curW
        uScratch[3] = curH
        device.queue.writeBuffer(mipUniforms[0], 0, uScratch)
        lastSrcW = sw
        lastSrcH = sh
      }
      if (cachedBaseDepthView !== depthView || !cachedBaseBindGroup) {
        cachedBaseDepthView = depthView
        cachedBaseBindGroup = device.createBindGroup({
          label: 'hiz-base-bg',
          layout: baseBgl,
          entries: [
            { binding: 0, resource: { buffer: mipUniforms[0] } },
            { binding: 1, resource: depthView },
            { binding: 2, resource: mipViews[0] },
          ],
        })
      }

      const pass = encoder.beginComputePass({ label: 'hiz-pyramid-build' })
      pass.setPipeline(basePipe)
      pass.setBindGroup(0, cachedBaseBindGroup)
      pass.dispatchWorkgroups((curW + 7) >>> 3, (curH + 7) >>> 3, 1)

      if (curMips > 1) {
        pass.setPipeline(mipPipe)
        let dw = curW
        let dh = curH
        for (let m = 1; m < curMips; m++) {
          dw = Math.max(1, dw >> 1)
          dh = Math.max(1, dh >> 1)
          pass.setBindGroup(0, mipBindGroups[m - 1])
          pass.dispatchWorkgroups((dw + 7) >>> 3, (dh + 7) >>> 3, 1)
        }
      }
      pass.end()
      builtOnce = true
      return snapshot
    },
    destroy() {
      if (dead) return
      dead = true
      builtOnce = false
      try { hizTex?.destroy() } catch { /* ignore */ }
      hizTex = null
      fullView = null
      mipViews = []
      mipBindGroups = []
      cachedBaseDepthView = null
      cachedBaseBindGroup = null
      try { dummyTex.destroy() } catch { /* ignore */ }
      for (let i = 0; i < mipUniforms.length; i++) {
        try { mipUniforms[i].destroy() } catch { /* ignore */ }
      }
    },
  }
}

/**
 * Pure-CPU reference implementation of the conservative Reversed-Z Hi-Z AABB visibility test
 * (exact mirror of `HIZ_OCCLUSION_WGSL` `hizTestAabbVisible`) for deterministic unit verification.
 */
export function hizTestAabbCpu(
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  vp: ArrayLike<number>,
  mips: readonly Float32Array[],
  hizW: number,
  hizH: number,
): boolean {
  let uvMinX = Infinity, uvMinY = Infinity
  let uvMaxX = -Infinity, uvMaxY = -Infinity
  let maxZ = 0
  for (let i = 0; i < 8; i++) {
    const cx = (i & 1) ? bMax[0] : bMin[0]
    const cy = (i & 2) ? bMax[1] : bMin[1]
    const cz = (i & 4) ? bMax[2] : bMin[2]
    const clipX = vp[0] * cx + vp[4] * cy + vp[8] * cz + vp[12]
    const clipY = vp[1] * cx + vp[5] * cy + vp[9] * cz + vp[13]
    const clipZ = vp[2] * cx + vp[6] * cy + vp[10] * cz + vp[14]
    const clipW = vp[3] * cx + vp[7] * cy + vp[11] * cz + vp[15]
    if (clipW <= NEAR * 1.05) return true
    const invW = 1 / clipW
    const uvX = clipX * invW * 0.5 + 0.5
    const uvY = 0.5 - clipY * invW * 0.5
    if (uvX < uvMinX) uvMinX = uvX
    if (uvY < uvMinY) uvMinY = uvY
    if (uvX > uvMaxX) uvMaxX = uvX
    if (uvY > uvMaxY) uvMaxY = uvY
    const nz = clipZ * invW
    if (nz > maxZ) maxZ = nz
  }
  const cMinX = Math.max(0, Math.min(1, uvMinX))
  const cMinY = Math.max(0, Math.min(1, uvMinY))
  const cMaxX = Math.max(0, Math.min(1, uvMaxX))
  const cMaxY = Math.max(0, Math.min(1, uvMaxY))
  if (cMaxX < cMinX || cMaxY < cMinY) return true

  const t0x = Math.max(0, Math.min(hizW - 1, Math.floor(cMinX * hizW) - 1))
  const t0y = Math.max(0, Math.min(hizH - 1, Math.floor(cMinY * hizH) - 1))
  const t1x = Math.max(0, Math.min(hizW - 1, Math.floor(cMaxX * hizW) + 1))
  const t1y = Math.max(0, Math.min(hizH - 1, Math.floor(cMaxY * hizH) + 1))

  const span = Math.max(t1x - t0x + 1, t1y - t0y + 1)
  const maxMip = mips.length - 1
  const mip = span > 1 ? Math.min(maxMip, Math.ceil(Math.log2(span))) : 0
  const mw = Math.max(1, hizW >> mip)
  const mh = Math.max(1, hizH >> mip)
  const p0x = Math.max(0, Math.min(mw - 1, t0x >> mip))
  const p0y = Math.max(0, Math.min(mh - 1, t0y >> mip))
  const p1x = Math.max(0, Math.min(mw - 1, t1x >> mip))
  const p1y = Math.max(0, Math.min(mh - 1, t1y >> mip))
  const data = mips[mip]
  const z00 = data[p0y * mw + p0x]
  const z10 = data[p0y * mw + p1x]
  const z01 = data[p1y * mw + p0x]
  const z11 = data[p1y * mw + p1x]
  const occMinZ = Math.min(z00, z10, z01, z11)
  return (maxZ * 1.005 + 1e-5) >= occMinZ
}
