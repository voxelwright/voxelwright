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
import { createComputePipeline, createComputePipelineAsync } from './pipeline-registry.ts'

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

/**
 * Shared-memory Single-Pass Downsampler (SPD) for Reversed-Z Hi-Z (#1557, #2646).
 * Each `@workgroup_size(16, 16)` workgroup (256 threads) covers a 16x16 mip-0 tile and reduces mips 0..3
 * in workgroup shared memory (4 storage textures = WebGPU baseline limit).
 *
 * When the workgroup's source X span is `<= 128` px (every viewport up to 4K+ at 512px mip-0), threads
 * cooperatively load each source scanline with unit-stride coalesced reads (`tid & 127` along X, split
 * across rows 0..7 and 8..15) into `colMin` (`8 KiB` workgroup storage, reusing straddled rows in
 * registers) before reducing horizontally from shared memory — eliminating uncoalesced stride-7 loads
 * and duplicate straddled-pixel fetches while keeping 0.0 ULP parity with `HIZ_BUILD_WGSL`.
 */
export const HIZ_SPD_BASE_WGSL = /* wgsl */ `
struct HiZSpdBaseU {
  // x: srcW, y: srcH, z: mip0W, w: mip0H
  dims: vec4u,
  // x: totalMips (1..12), yzw: unused
  counts: vec4u,
}

@group(0) @binding(0) var<uniform> u: HiZSpdBaseU;
@group(0) @binding(1) var srcDepth: texture_depth_2d;
@group(0) @binding(2) var outMip0: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var outMip1: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var outMip2: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var outMip3: texture_storage_2d<r32float, write>;

var<workgroup> spd: array<f32, 256>;
var<workgroup> colMin: array<f32, 2048>;

fn sampleBaseMin(coord: vec2u) -> f32 {
  let srcW = u.dims.x;
  let srcH = u.dims.y;
  let dstW = u.dims.z;
  let dstH = u.dims.w;
  let cx = min(coord.x, dstW - 1u);
  let cy = min(coord.y, dstH - 1u);
  let x0 = (cx * srcW) / dstW;
  let x1 = min(srcW - 1u, ((cx + 1u) * srcW + dstW - 1u) / dstW - 1u);
  let y0 = (cy * srcH) / dstH;
  let y1 = min(srcH - 1u, ((cy + 1u) * srcH + dstH - 1u) / dstH - 1u);
  var minZ = 1.0;
  for (var py = y0; py <= y1; py++) {
    for (var px = x0; px <= x1; px++) {
      minZ = min(minZ, textureLoad(srcDepth, vec2i(i32(px), i32(py)), 0));
    }
  }
  return minZ;
}

@compute @workgroup_size(16, 16, 1)
fn cs_hiz_spd_base(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lx = lid.x;
  let ly = lid.y;
  let srcW = u.dims.x;
  let srcH = u.dims.y;
  let mip0W = u.dims.z;
  let mip0H = u.dims.w;
  let mipCount = u.counts.x;
  let m0 = vec2u(wg.x * 16u + lx, wg.y * 16u + ly);

  let gx0 = min(wg.x * 16u, mip0W - 1u);
  let gxEnd = min(wg.x * 16u + 15u, mip0W - 1u);
  let srcX0 = (gx0 * srcW) / mip0W;
  let srcX1 = min(srcW - 1u, ((gxEnd + 1u) * srcW + mip0W - 1u) / mip0W - 1u);
  let tileSrcW = select(0u, srcX1 - srcX0 + 1u, srcX1 >= srcX0);

  var z0 = 1.0;
  if (tileSrcW > 0u && tileSrcW <= 128u) {
    let tid = ly * 16u + lx;
    let cx = tid & 127u;
    let halfIdx = tid >> 7u;
    if (cx < tileSrcW) {
      let px = i32(srcX0 + cx);
      let ryBase = halfIdx * 8u;
      var prevPy: i32 = -1;
      var prevVal = 1.0;
      for (var r = 0u; r < 8u; r++) {
        let gy = wg.y * 16u + ryBase + r;
        if (gy >= mip0H) { break; }
        let y0 = (gy * srcH) / mip0H;
        let y1 = min(srcH - 1u, ((gy + 1u) * srcH + mip0H - 1u) / mip0H - 1u);
        var m = 1.0;
        for (var py = y0; py <= y1; py++) {
          let ipy = i32(py);
          var d: f32;
          if (ipy == prevPy) {
            d = prevVal;
          } else {
            d = textureLoad(srcDepth, vec2i(px, ipy), 0);
            prevPy = ipy;
            prevVal = d;
          }
          m = min(m, d);
        }
        colMin[(ryBase + r) * 128u + cx] = m;
      }
    }
    workgroupBarrier();
    if (m0.x < mip0W && m0.y < mip0H) {
      let x0 = (m0.x * srcW) / mip0W;
      let x1 = min(srcW - 1u, ((m0.x + 1u) * srcW + mip0W - 1u) / mip0W - 1u);
      let rowOff = ly * 128u;
      var minZ = 1.0;
      for (var px = x0; px <= x1; px++) {
        minZ = min(minZ, colMin[rowOff + (px - srcX0)]);
      }
      z0 = minZ;
      textureStore(outMip0, vec2i(m0), vec4f(z0, 0.0, 0.0, 0.0));
    }
  } else {
    if (m0.x < mip0W && m0.y < mip0H) {
      z0 = sampleBaseMin(m0);
      textureStore(outMip0, vec2i(m0), vec4f(z0, 0.0, 0.0, 0.0));
    }
  }
  spd[ly * 16u + lx] = z0;
  workgroupBarrier();

  if ((lx & 1u) == 0u && (ly & 1u) == 0u) {
    let m1 = m0 >> vec2u(1u);
    let m1W = max(1u, mip0W >> 1u);
    let m1H = max(1u, mip0H >> 1u);
    if (mipCount > 1u && m1.x < m1W && m1.y < m1H) {
      let nx = select(lx + 1u, lx, m0.x + 1u >= mip0W);
      let ny = select(ly + 1u, ly, m0.y + 1u >= mip0H);
      let z1 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip1, vec2i(m1), vec4f(z1, 0.0, 0.0, 0.0));
      spd[ly * 16u + lx] = z1;
    }
  }
  workgroupBarrier();

  if ((lx & 3u) == 0u && (ly & 3u) == 0u) {
    let m2 = m0 >> vec2u(2u);
    let m1 = m0 >> vec2u(1u);
    let m1W = max(1u, mip0W >> 1u);
    let m1H = max(1u, mip0H >> 1u);
    let m2W = max(1u, mip0W >> 2u);
    let m2H = max(1u, mip0H >> 2u);
    if (mipCount > 2u && m2.x < m2W && m2.y < m2H) {
      let nx = select(lx + 2u, lx, m1.x + 1u >= m1W);
      let ny = select(ly + 2u, ly, m1.y + 1u >= m1H);
      let z2 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip2, vec2i(m2), vec4f(z2, 0.0, 0.0, 0.0));
      spd[ly * 16u + lx] = z2;
    }
  }
  workgroupBarrier();

  if ((lx & 7u) == 0u && (ly & 7u) == 0u) {
    let m3 = m0 >> vec2u(3u);
    let m2 = m0 >> vec2u(2u);
    let m2W = max(1u, mip0W >> 2u);
    let m2H = max(1u, mip0H >> 2u);
    let m3W = max(1u, mip0W >> 3u);
    let m3H = max(1u, mip0H >> 3u);
    if (mipCount > 3u && m3.x < m3W && m3.y < m3H) {
      let nx = select(lx + 4u, lx, m2.x + 1u >= m2W);
      let ny = select(ly + 4u, ly, m2.y + 1u >= m2H);
      let z3 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip3, vec2i(m3), vec4f(z3, 0.0, 0.0, 0.0));
    }
  }
}
`

/**
 * Shared-memory SPD tail stage (#1557): reduces up to 4 mip levels (`M+1..M+4`) in a single compute dispatch
 * from `srcMip` (mip `M`). Each `@workgroup_size(16, 16)` workgroup covers a 16x16 tile of `M+1` (1 thread/texel).
 */
export const HIZ_SPD_TAIL_WGSL = /* wgsl */ `
struct HiZSpdTailU {
  // x: srcW, y: srcH, z: d0W (M+1), w: d0H (M+1)
  dims: vec4u,
  // x: outLevels (1..4), yzw: unused
  counts: vec4u,
}

@group(0) @binding(0) var<uniform> u: HiZSpdTailU;
@group(0) @binding(1) var srcMip: texture_2d<f32>;
@group(0) @binding(2) var outMip0: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var outMip1: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var outMip2: texture_storage_2d<r32float, write>;
@group(0) @binding(5) var outMip3: texture_storage_2d<r32float, write>;

var<workgroup> spd: array<f32, 256>;

fn loadReduced2x2(dstCoord: vec2u, maxSrc: vec2i) -> f32 {
  let base = vec2i(i32(dstCoord.x * 2u), i32(dstCoord.y * 2u));
  let z00 = textureLoad(srcMip, min(base, maxSrc), 0).r;
  let z10 = textureLoad(srcMip, min(base + vec2i(1, 0), maxSrc), 0).r;
  let z01 = textureLoad(srcMip, min(base + vec2i(0, 1), maxSrc), 0).r;
  let z11 = textureLoad(srcMip, min(base + vec2i(1, 1), maxSrc), 0).r;
  return min(min(z00, z10), min(z01, z11));
}

@compute @workgroup_size(16, 16, 1)
fn cs_hiz_spd_tail(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lx = lid.x;
  let ly = lid.y;
  let maxSrc = vec2i(i32(u.dims.x) - 1, i32(u.dims.y) - 1);
  let d0W = u.dims.z;
  let d0H = u.dims.w;
  let outLevels = u.counts.x;
  let m0 = vec2u(wg.x * 16u + lx, wg.y * 16u + ly);

  var z0 = 1.0;
  if (m0.x < d0W && m0.y < d0H) {
    z0 = loadReduced2x2(m0, maxSrc);
    textureStore(outMip0, vec2i(m0), vec4f(z0, 0.0, 0.0, 0.0));
  }
  spd[ly * 16u + lx] = z0;
  workgroupBarrier();

  if ((lx & 1u) == 0u && (ly & 1u) == 0u) {
    let m1 = m0 >> vec2u(1u);
    let d1W = max(1u, d0W >> 1u);
    let d1H = max(1u, d0H >> 1u);
    if (outLevels > 1u && m1.x < d1W && m1.y < d1H) {
      let nx = select(lx + 1u, lx, m0.x + 1u >= d0W);
      let ny = select(ly + 1u, ly, m0.y + 1u >= d0H);
      let z1 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip1, vec2i(m1), vec4f(z1, 0.0, 0.0, 0.0));
      spd[ly * 16u + lx] = z1;
    }
  }
  workgroupBarrier();

  if ((lx & 3u) == 0u && (ly & 3u) == 0u) {
    let m2 = m0 >> vec2u(2u);
    let m1 = m0 >> vec2u(1u);
    let d1W = max(1u, d0W >> 1u);
    let d1H = max(1u, d0H >> 1u);
    let d2W = max(1u, d0W >> 2u);
    let d2H = max(1u, d0H >> 2u);
    if (outLevels > 2u && m2.x < d2W && m2.y < d2H) {
      let nx = select(lx + 2u, lx, m1.x + 1u >= d1W);
      let ny = select(ly + 2u, ly, m1.y + 1u >= d1H);
      let z2 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip2, vec2i(m2), vec4f(z2, 0.0, 0.0, 0.0));
      spd[ly * 16u + lx] = z2;
    }
  }
  workgroupBarrier();

  if ((lx & 7u) == 0u && (ly & 7u) == 0u) {
    let m3 = m0 >> vec2u(3u);
    let m2 = m0 >> vec2u(2u);
    let d2W = max(1u, d0W >> 2u);
    let d2H = max(1u, d0H >> 2u);
    let d3W = max(1u, d0W >> 3u);
    let d3H = max(1u, d0H >> 3u);
    if (outLevels > 3u && m3.x < d3W && m3.y < d3H) {
      let nx = select(lx + 4u, lx, m2.x + 1u >= d2W);
      let ny = select(ly + 4u, ly, m2.y + 1u >= d2H);
      let z3 = min(
        min(spd[ly * 16u + lx], spd[ly * 16u + nx]),
        min(spd[ny * 16u + lx], spd[ny * 16u + nx]),
      );
      textureStore(outMip3, vec2i(m3), vec4f(z3, 0.0, 0.0, 0.0));
    }
  }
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

/**
 * Minimum far-model occluder distance (10 cm cells = 300 m) required for `frame-overlays` (`pieces` &
 * `street-trees`, max reach 260 m) to reuse the pre-`far` Hi-Z pyramid built on the same `GPUCommandEncoder`
 * without rebuilding (#2646). Under Reversed-Z (`greater`), any later pass (`far`, water, rubble, grass)
 * can only increase depth (closer), so the pre-`far` pyramid is mathematically conservative everywhere and
 * equally tight for every foreground overlay strictly nearer than the far handover.
 */
export const SHARED_HIZ_MIN_OCCLUDER_CELLS = 3000

interface SharedHiZRecord {
  readonly depthView: GPUTextureView
  readonly viewW: number
  readonly viewH: number
  readonly snapshot: HiZSnapshot
  readonly minOccluderDistCells: number
}

const sharedHiZByEncoder = new WeakMap<GPUCommandEncoder, SharedHiZRecord>()

/** Publishes a Reversed-Z Hi-Z pyramid built on `encoder` from `(depthView, viewW, viewH)` for downstream passes. */
export function publishSharedHiZ(
  encoder: GPUCommandEncoder,
  depthView: GPUTextureView,
  viewW: number,
  viewH: number,
  snapshot: HiZSnapshot,
  minOccluderDistCells: number,
): void {
  sharedHiZByEncoder.set(encoder, {
    depthView,
    viewW: Math.max(1, Math.floor(viewW)),
    viewH: Math.max(1, Math.floor(viewH)),
    snapshot,
    minOccluderDistCells,
  })
}

/**
 * Returns a matching Reversed-Z Hi-Z snapshot already built on `encoder` from the exact same
 * `(depthView, viewW, viewH)` when its subsequent occluders sit at or past `minRequiredOccluderDistCells`,
 * or `null` when a fresh `hiz-build` is needed.
 */
export function lookupSharedHiZ(
  encoder: GPUCommandEncoder,
  depthView: GPUTextureView,
  viewW: number,
  viewH: number,
  minRequiredOccluderDistCells = SHARED_HIZ_MIN_OCCLUDER_CELLS,
): HiZSnapshot | null {
  const rec = sharedHiZByEncoder.get(encoder)
  if (!rec) return null
  if (
    rec.depthView !== depthView
    || rec.viewW !== Math.max(1, Math.floor(viewW))
    || rec.viewH !== Math.max(1, Math.floor(viewH))
    || rec.minOccluderDistCells < minRequiredOccluderDistCells
  ) {
    return null
  }
  return rec.snapshot
}

/** Clears any shared Hi-Z record associated with `encoder`. */
export function clearSharedHiZ(encoder: GPUCommandEncoder): void {
  sharedHiZByEncoder.delete(encoder)
}

export interface HiZPyramid {
  /** Resolves once the async Hi-Z compute pipelines are compiled. */
  warm(): Promise<void>
  /** Ensures pyramid allocation matches `[viewW, viewH]` and builds all mips from `depthView` on `encoder`. */
  build(encoder: GPUCommandEncoder, depthView: GPUTextureView, viewW: number, viewH: number): HiZSnapshot | null
  /** Latest built pyramid snapshot (or null before first build / after destroy). */
  current(): HiZSnapshot | null
  /** Number of compute dispatches executed by the last `build()` call (SPD reduces 10 mips to 3 dispatches). */
  readonly lastDispatchCount: number
  /** 1x1 zero-filled fallback `r32float` view for bind groups when Hi-Z occlusion is inactive. */
  readonly dummyView: GPUTextureView
  /** True after `destroy()`. */
  readonly destroyed: boolean
  /** Releases only the screen-sized pyramid texture (preserving compiled pipelines and scratch resources). */
  releaseTarget(): void
  /** Releases all GPU textures and buffers owned by this pyramid. */
  destroy(): void
}

interface HizLayouts {
  readonly spdBaseBgl: GPUBindGroupLayout
  readonly spdTailBgl: GPUBindGroupLayout
  readonly baseMod: GPUShaderModule
  readonly tailMod: GPUShaderModule
  readonly basePl: GPUPipelineLayout
  readonly tailPl: GPUPipelineLayout
}

/**
 * The SPD layouts and shader modules, once a device (#1878). Each pyramid used to make its own, and so its own two
 * pipelines: the previous and current Hi-Z of a renderer compiled the same pair twice.
 */
const hizLayoutMemo = new WeakMap<GPUDevice, HizLayouts>()

function hizLayoutsFor(device: GPUDevice): HizLayouts {
  let made = hizLayoutMemo.get(device)
  if (!made) {
  const spdBaseBgl = device.createBindGroupLayout({
    label: 'hiz-spd-base-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 32 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })
  const spdTailBgl = device.createBindGroupLayout({
    label: 'hiz-spd-tail-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 32 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'r32float' } },
    ],
  })

  const baseMod = device.createShaderModule({ label: 'hiz-spd-base', code: HIZ_SPD_BASE_WGSL })
  const tailMod = device.createShaderModule({ label: 'hiz-spd-tail', code: HIZ_SPD_TAIL_WGSL })
  const basePl = device.createPipelineLayout({ label: 'hiz-spd-base-pl', bindGroupLayouts: [spdBaseBgl] })
  const tailPl = device.createPipelineLayout({ label: 'hiz-spd-tail-pl', bindGroupLayouts: [spdTailBgl] })
    made = { spdBaseBgl, spdTailBgl, baseMod, tailMod, basePl, tailPl }
    hizLayoutMemo.set(device, made)
  }
  return made
}

const hizPipelineMemo = new WeakMap<GPUDevice, Promise<{ readonly base: GPUComputePipeline; readonly tail: GPUComputePipeline }>>()

/** The two SPD pipelines, once a device, in `first5m`; a failed build is forgotten so the next pyramid tries again. */
function hizPipelinesFor(device: GPUDevice): Promise<{ readonly base: GPUComputePipeline; readonly tail: GPUComputePipeline }> {
  let made = hizPipelineMemo.get(device)
  if (!made) {
    const { baseMod, tailMod, basePl, tailPl } = hizLayoutsFor(device)
    const mk = typeof device.createComputePipelineAsync === 'function'
      ? (d: GPUComputePipelineDescriptor) => createComputePipelineAsync(device, d, { warmPhase: 'first5m' })
      : (d: GPUComputePipelineDescriptor) => Promise.resolve(createComputePipeline(device, d, { warmPhase: 'first5m', allowSync: true }))
    const building = Promise.all([
      mk({ label: 'hiz-spd-base-pipe', layout: basePl, compute: { module: baseMod, entryPoint: 'cs_hiz_spd_base' } }),
      mk({ label: 'hiz-spd-tail-pipe', layout: tailPl, compute: { module: tailMod, entryPoint: 'cs_hiz_spd_tail' } }),
    ]).then(([base, tail]) => ({ base, tail }))
    made = building
    hizPipelineMemo.set(device, building)
    building.catch(() => { if (hizPipelineMemo.get(device) === building) hizPipelineMemo.delete(device) })
  }
  return made
}

/** Compiles the Hi-Z SPD pipelines and nothing else (no pyramid textures), for the loader's warmup (#1878). */
export async function warmHizPipelines(device: GPUDevice): Promise<void> {
  await hizPipelinesFor(device)
}

/**
 * Creates a reusable Reversed-Z Hi-Z min-depth pyramid builder using shared-memory SPD (#1557).
 * Folds up to 4 mip levels per compute dispatch in workgroup shared memory (cutting a 512x256
 * 10-mip pyramid from 10 dispatches to 3 in one compute pass) with bit-for-bit parity against
 * the sequential 2x2 reference pyramid, zero steady-state allocations, and baseline WebGPU limits.
 */
export function createHiZPyramid(
  device: GPUDevice,
  opts: { readonly maxWidth?: number; readonly maxHeight?: number } = {},
): HiZPyramid {
  const maxW = opts.maxWidth ?? HIZ_MAX_WIDTH
  const maxH = opts.maxHeight ?? HIZ_MAX_HEIGHT

  const { spdBaseBgl, spdTailBgl } = hizLayoutsFor(device)
  let basePipe: GPUComputePipeline | null = null
  let tailPipe: GPUComputePipeline | null = null
  let warmError: string | null = null
  let warmPromise: Promise<void> | null = null
  const warm = (): Promise<void> => {
    if (basePipe && tailPipe) return Promise.resolve()
    if (warmPromise) return warmPromise
    const warming: Promise<void> = hizPipelinesFor(device).then(({ base, tail }) => {
      if (!dead) { basePipe = base; tailPipe = tail }
    }, (err: unknown) => {
      warmError = err instanceof Error ? err.message : String(err)
      // Forgotten, so the next `warm()` builds again rather than replaying this rejection (#1878).
      if (warmPromise === warming) warmPromise = null
      throw err instanceof Error ? err : new Error(warmError)
    })
    warmPromise = warming
    return warming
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

  // 1x1 write-only scratch storage textures so unused trailing SPD mip bindings stay disjoint and valid.
  const scratchStorageTexs: GPUTexture[] = []
  const scratchStorageViews: GPUTextureView[] = []
  for (let i = 0; i < 3; i++) {
    const t = device.createTexture({
      label: `hiz-spd-scratch-${i}`,
      size: [1, 1],
      format: 'r32float',
      usage: GPUTextureUsage.STORAGE_BINDING,
    })
    scratchStorageTexs.push(t)
    scratchStorageViews.push(t.createView())
  }

  // Up to 3 SPD stages cover 12 mips (0..3, 4..7, 8..11) — 32 bytes each = 96 B total.
  const MAX_MIPS = 12
  const MAX_STAGES = 3
  const stageUniforms: GPUBuffer[] = []
  for (let i = 0; i < MAX_STAGES; i++) {
    stageUniforms.push(device.createBuffer({
      label: `hiz-spd-u-${i}`,
      size: 32,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }))
  }
  const uScratch = new Uint32Array(8)

  interface TailStage {
    readonly bg: GPUBindGroup
    readonly wgX: number
    readonly wgY: number
  }

  let hizTex: GPUTexture | null = null
  let fullView: GPUTextureView | null = null
  let mipViews: GPUTextureView[] = []
  let tailStages: TailStage[] = []
  let baseGroups = new WeakMap<GPUTextureView, GPUBindGroup>()
  let curW = 0
  let curH = 0
  let curMips = 0
  let lastSrcW = 0
  let lastSrcH = 0
  let lastDispatches = 0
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

  const mipViewOrScratch = (mipIdx: number, slot: number): GPUTextureView =>
    mipIdx < curMips ? mipViews[mipIdx] : scratchStorageViews[slot]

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
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    fullView = hizTex.createView({ baseMipLevel: 0, mipLevelCount: curMips })
    mipViews = new Array(curMips)
    for (let m = 0; m < curMips; m++) {
      mipViews[m] = hizTex.createView({ baseMipLevel: m, mipLevelCount: 1 })
    }

    // Build tail SPD stages for mips 4..7 (stage 1) and 8..11 (stage 2).
    tailStages = []
    for (let stage = 1; stage < MAX_STAGES; stage++) {
      const firstOutMip = stage * 4
      if (firstOutMip >= curMips) break
      const srcMipIdx = firstOutMip - 1
      const srcW = Math.max(1, curW >> srcMipIdx)
      const srcH = Math.max(1, curH >> srcMipIdx)
      const d0W = Math.max(1, curW >> firstOutMip)
      const d0H = Math.max(1, curH >> firstOutMip)
      const outLevels = Math.min(4, curMips - firstOutMip)
      uScratch[0] = srcW
      uScratch[1] = srcH
      uScratch[2] = d0W
      uScratch[3] = d0H
      uScratch[4] = outLevels
      uScratch[5] = 0; uScratch[6] = 0; uScratch[7] = 0
      device.queue.writeBuffer(stageUniforms[stage], 0, uScratch)
      const bg = device.createBindGroup({
        label: `hiz-spd-tail-bg-${stage}`,
        layout: spdTailBgl,
        entries: [
          { binding: 0, resource: { buffer: stageUniforms[stage] } },
          { binding: 1, resource: mipViews[srcMipIdx] },
          { binding: 2, resource: mipViews[firstOutMip] },
          { binding: 3, resource: mipViewOrScratch(firstOutMip + 1, 0) },
          { binding: 4, resource: mipViewOrScratch(firstOutMip + 2, 1) },
          { binding: 5, resource: mipViewOrScratch(firstOutMip + 3, 2) },
        ],
      })
      tailStages.push({ bg, wgX: (d0W + 15) >>> 4, wgY: (d0H + 15) >>> 4 })
    }

    baseGroups = new WeakMap()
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
    get lastDispatchCount() { return lastDispatches },
    current() {
      return !dead && builtOnce && fullView ? snapshot : null
    },
    build(encoder, depthView, viewW, viewH) {
      if (dead || !basePipe || !tailPipe) return null
      const sw = Math.max(1, Math.floor(viewW))
      const sh = Math.max(1, Math.floor(viewH))
      if (sw !== lastSrcW || sh !== lastSrcH) ensureSize(sw, sh)
      if (!hizTex || !fullView) return null

      if (sw !== lastSrcW || sh !== lastSrcH) {
        uScratch[0] = sw
        uScratch[1] = sh
        uScratch[2] = curW
        uScratch[3] = curH
        uScratch[4] = curMips
        uScratch[5] = 0; uScratch[6] = 0; uScratch[7] = 0
        device.queue.writeBuffer(stageUniforms[0], 0, uScratch)
        lastSrcW = sw
        lastSrcH = sh
      }
      let baseGroup = baseGroups.get(depthView)
      if (!baseGroup) {
        baseGroup = device.createBindGroup({
          label: 'hiz-spd-base-bg',
          layout: spdBaseBgl,
          entries: [
            { binding: 0, resource: { buffer: stageUniforms[0] } },
            { binding: 1, resource: depthView },
            { binding: 2, resource: mipViews[0] },
            { binding: 3, resource: mipViewOrScratch(1, 0) },
            { binding: 4, resource: mipViewOrScratch(2, 1) },
            { binding: 5, resource: mipViewOrScratch(3, 2) },
          ],
        })
        baseGroups.set(depthView, baseGroup)
      }

      const pass = encoder.beginComputePass({ label: 'hiz-pyramid-spd' })
      pass.setPipeline(basePipe)
      pass.setBindGroup(0, baseGroup)
      pass.dispatchWorkgroups((curW + 15) >>> 4, (curH + 15) >>> 4, 1)
      let dispatches = 1

      if (tailStages.length > 0) {
        pass.setPipeline(tailPipe)
        for (let i = 0; i < tailStages.length; i++) {
          const st = tailStages[i]
          pass.setBindGroup(0, st.bg)
          pass.dispatchWorkgroups(st.wgX, st.wgY, 1)
          dispatches++
        }
      }
      pass.end()
      lastDispatches = dispatches
      builtOnce = true
      return snapshot
    },
    releaseTarget() {
      if (dead) return
      builtOnce = false
      if (hizTex) {
        const old = hizTex
        const done = device.queue.onSubmittedWorkDone?.()
        if (done) void done.then(() => { try { old.destroy() } catch { /* ignore */ } }, () => { try { old.destroy() } catch { /* ignore */ } })
        else { try { old.destroy() } catch { /* ignore */ } }
      }
      hizTex = null
      fullView = null
      mipViews = []
      tailStages = []
      baseGroups = new WeakMap()
      curW = 0
      curH = 0
      curMips = 0
      lastSrcW = 0
      lastSrcH = 0
      version++
      snapshot.view = dummyView
      snapshot.width = 1
      snapshot.height = 1
      snapshot.maxMip = 0
      snapshot.version = version
    },
    destroy() {
      if (dead) return
      dead = true
      builtOnce = false
      try { hizTex?.destroy() } catch { /* ignore */ }
      hizTex = null
      fullView = null
      mipViews = []
      tailStages = []
      baseGroups = new WeakMap()
      try { dummyTex.destroy() } catch { /* ignore */ }
      for (let i = 0; i < scratchStorageTexs.length; i++) {
        try { scratchStorageTexs[i].destroy() } catch { /* ignore */ }
      }
      for (let i = 0; i < stageUniforms.length; i++) {
        try { stageUniforms[i].destroy() } catch { /* ignore */ }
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
