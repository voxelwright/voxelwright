// Bloom: the shared-memory single-pass downsampler pyramid and the grow-only targets it draws into (#1557, #1603).
import { BLOOM_DAY_MATTE_OVER, BLOOM_NIGHT_OVER, BLOOM_MATTE_KNEE } from '../../probe/gpu.ts'
import { fittedAllocationSize } from '../target-fit.ts'
import type { GlowState } from './state.ts'
import type { GlowSource, Kept } from './types.ts'
import { bind } from './binds.ts'

/**
 * Shared-memory Single-Pass Downsampler (SPD) for the linear HDR bloom pyramid (#1557).
 * Replaces 5..9 sequential fragment render passes with 1 compute pass (2 dispatches):
 *   1. `cs_bloom_spd` (or `cs_bloom_spd_mip0` after albedo-preserving bright extraction):
 *      computes Karis-averaged soft-knee bright mip 0 and reduces mips 1..3 in workgroup shared memory.
 *   2. `cs_bloom_upsample`: multi-mip bilinear tent-filter combine into the quarter-res spread texture.
 */
export const BLOOM_SPD_WGSL = /* wgsl */ `
struct BloomSpdU {
  // xy: srcUvMax, zw: srcUvClamp
  srcUv: vec4f,
  // xy: brightStep, z: night (0..1), w: exposure (byte offset 28, copied by histogram)
  extract: vec4f,
  // x: qW (active mip0 W), y: qH (active mip0 H), z: mipCount (1..4), w: nightMaskFixed (u32 bitcast f32)
  dims: vec4u,
  // xy: invAllocQ, zw: qUvClamp
  upUv: vec4f,
}

@group(0) @binding(0) var<uniform> bu: BloomSpdU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var linSamp: sampler;
@group(0) @binding(3) var outMip0: texture_storage_2d<rgba16float, write>;
@group(0) @binding(4) var outMip1: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var outMip2: texture_storage_2d<rgba16float, write>;
@group(0) @binding(6) var outMip3: texture_storage_2d<rgba16float, write>;

var<workgroup> spdBuf: array<vec4f, 64>;

fn spdLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

fn spdSoftBloom(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  let soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  let rq = (soft * soft) / max(4.0 * knee, 1e-5);
  let contrib = max(rq, br - threshold) / max(br, 1e-5);
  return c * contrib;
}

fn spdExtractBright(coord: vec2u, qSize: vec2f) -> vec4f {
  if (coord.x >= bu.dims.x || coord.y >= bu.dims.y) { return vec4f(0.0); }
  let uv = (vec2f(coord) + vec2f(0.5)) / qSize;
  let base = uv * bu.srcUv.xy;
  let stepUv = bu.extract.xy;
  let lo = stepUv * 0.5;
  let hi = max(lo, bu.srcUv.zw);
  let exposure = bu.extract.w;
  let nightMask = min(bu.extract.z * 1.45, 1.0);
  let threshold = mix(${BLOOM_DAY_MATTE_OVER.toFixed(3)}, ${BLOOM_NIGHT_OVER.toFixed(3)}, nightMask);
  let knee = ${BLOOM_MATTE_KNEE.toFixed(3)};
  var sum = vec3f(0.0);
  var wSum = 0.0;
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * stepUv * 2.0, lo, hi);
    let raw = max(textureSampleLevel(srcTex, linSamp, suv, 0.0).rgb, vec3f(0.0));
    let exposed = min(raw * exposure, vec3f(20.0));
    let rawBloom = spdSoftBloom(exposed, threshold, knee);
    let b = rawBloom / (1.0 + spdLuma(rawBloom) * 0.05);
    let w = 1.0 / (1.0 + spdLuma(b) * 0.08);
    sum += b * w;
    wSum += w;
  }
  return vec4f(min(sum / max(wSum, 1e-5), vec3f(60000.0)), 1.0);
}

fn spdReduce4(a: vec4f, b: vec4f, c: vec4f, d: vec4f) -> vec4f {
  let wSum = a.w + b.w + c.w + d.w;
  if (wSum <= 0.0) { return vec4f(0.0); }
  return vec4f((a.rgb * a.w + b.rgb * b.w + c.rgb * c.w + d.rgb * d.w) / wSum, 1.0);
}

@compute @workgroup_size(8, 8, 1)
fn cs_bloom_spd(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lx = lid.x;
  let ly = lid.y;
  let qW = bu.dims.x;
  let qH = bu.dims.y;
  let mipCount = bu.dims.z;
  let qSize = vec2f(f32(max(qW, 1u)), f32(max(qH, 1u)));

  let m1 = vec2u(wg.x * 8u + lx, wg.y * 8u + ly);
  let base0 = m1 * 2u;

  let c00 = spdExtractBright(base0 + vec2u(0u, 0u), qSize);
  let c10 = spdExtractBright(base0 + vec2u(1u, 0u), qSize);
  let c01 = spdExtractBright(base0 + vec2u(0u, 1u), qSize);
  let c11 = spdExtractBright(base0 + vec2u(1u, 1u), qSize);

  if (base0.x < qW && base0.y < qH) { textureStore(outMip0, vec2i(base0), vec4f(c00.rgb, 1.0)); }
  if (base0.x + 1u < qW && base0.y < qH) { textureStore(outMip0, vec2i(base0 + vec2u(1u, 0u)), vec4f(c10.rgb, 1.0)); }
  if (base0.x < qW && base0.y + 1u < qH) { textureStore(outMip0, vec2i(base0 + vec2u(0u, 1u)), vec4f(c01.rgb, 1.0)); }
  if (base0.x + 1u < qW && base0.y + 1u < qH) { textureStore(outMip0, vec2i(base0 + vec2u(1u, 1u)), vec4f(c11.rgb, 1.0)); }

  let r1 = spdReduce4(c00, c10, c01, c11);
  let m1W = max(1u, (qW + 1u) >> 1u);
  let m1H = max(1u, (qH + 1u) >> 1u);
  if (mipCount > 1u && m1.x < m1W && m1.y < m1H) {
    textureStore(outMip1, vec2i(m1), vec4f(r1.rgb, 1.0));
  }
  spdBuf[ly * 8u + lx] = r1;
  workgroupBarrier();

  if ((lx & 1u) == 0u && (ly & 1u) == 0u) {
    let a00 = spdBuf[ly * 8u + lx];
    let a10 = spdBuf[ly * 8u + lx + 1u];
    let a01 = spdBuf[(ly + 1u) * 8u + lx];
    let a11 = spdBuf[(ly + 1u) * 8u + lx + 1u];
    let r2 = spdReduce4(a00, a10, a01, a11);
    let m2 = m1 >> vec2u(1u);
    let m2W = max(1u, (qW + 3u) >> 2u);
    let m2H = max(1u, (qH + 3u) >> 2u);
    if (mipCount > 2u && m2.x < m2W && m2.y < m2H) {
      textureStore(outMip2, vec2i(m2), vec4f(r2.rgb, 1.0));
    }
    spdBuf[ly * 8u + lx] = r2;
  }
  workgroupBarrier();

  if ((lx & 3u) == 0u && (ly & 3u) == 0u) {
    let b00 = spdBuf[ly * 8u + lx];
    let b10 = spdBuf[ly * 8u + lx + 2u];
    let b01 = spdBuf[(ly + 2u) * 8u + lx];
    let b11 = spdBuf[(ly + 2u) * 8u + lx + 2u];
    let r3 = spdReduce4(b00, b10, b01, b11);
    let m3 = m1 >> vec2u(2u);
    let m3W = max(1u, (qW + 7u) >> 3u);
    let m3H = max(1u, (qH + 7u) >> 3u);
    if (mipCount > 3u && m3.x < m3W && m3.y < m3H) {
      textureStore(outMip3, vec2i(m3), vec4f(r3.rgb, 1.0));
    }
  }
}

fn loadMip0Texel(coord: vec2u) -> vec4f {
  if (coord.x >= bu.dims.x || coord.y >= bu.dims.y) { return vec4f(0.0); }
  let c = min(max(textureLoad(srcTex, vec2i(coord), 0).rgb, vec3f(0.0)), vec3f(60000.0));
  return vec4f(c, 1.0);
}

// Downsamples an already-extracted mip 0 (albedo-preserving brightAlbedo path) into mips 1..3 in one dispatch.
@compute @workgroup_size(8, 8, 1)
fn cs_bloom_spd_mip0(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let lx = lid.x;
  let ly = lid.y;
  let qW = bu.dims.x;
  let qH = bu.dims.y;
  let mipCount = bu.dims.z;
  let m1 = vec2u(wg.x * 8u + lx, wg.y * 8u + ly);
  let base0 = m1 * 2u;

  let c00 = loadMip0Texel(base0 + vec2u(0u, 0u));
  let c10 = loadMip0Texel(base0 + vec2u(1u, 0u));
  let c01 = loadMip0Texel(base0 + vec2u(0u, 1u));
  let c11 = loadMip0Texel(base0 + vec2u(1u, 1u));

  let r1 = spdReduce4(c00, c10, c01, c11);
  let m1W = max(1u, (qW + 1u) >> 1u);
  let m1H = max(1u, (qH + 1u) >> 1u);
  if (mipCount > 1u && m1.x < m1W && m1.y < m1H) {
    textureStore(outMip1, vec2i(m1), vec4f(r1.rgb, 1.0));
  }
  spdBuf[ly * 8u + lx] = r1;
  workgroupBarrier();

  if ((lx & 1u) == 0u && (ly & 1u) == 0u) {
    let a00 = spdBuf[ly * 8u + lx];
    let a10 = spdBuf[ly * 8u + lx + 1u];
    let a01 = spdBuf[(ly + 1u) * 8u + lx];
    let a11 = spdBuf[(ly + 1u) * 8u + lx + 1u];
    let r2 = spdReduce4(a00, a10, a01, a11);
    let m2 = m1 >> vec2u(1u);
    let m2W = max(1u, (qW + 3u) >> 2u);
    let m2H = max(1u, (qH + 3u) >> 2u);
    if (mipCount > 2u && m2.x < m2W && m2.y < m2H) {
      textureStore(outMip2, vec2i(m2), vec4f(r2.rgb, 1.0));
    }
    spdBuf[ly * 8u + lx] = r2;
  }
  workgroupBarrier();

  if ((lx & 3u) == 0u && (ly & 3u) == 0u) {
    let b00 = spdBuf[ly * 8u + lx];
    let b10 = spdBuf[ly * 8u + lx + 2u];
    let b01 = spdBuf[(ly + 2u) * 8u + lx];
    let b11 = spdBuf[(ly + 2u) * 8u + lx + 2u];
    let r3 = spdReduce4(b00, b10, b01, b11);
    let m3 = m1 >> vec2u(2u);
    let m3W = max(1u, (qW + 7u) >> 3u);
    let m3H = max(1u, (qH + 7u) >> 3u);
    if (mipCount > 3u && m3.x < m3W && m3.y < m3H) {
      textureStore(outMip3, vec2i(m3), vec4f(r3.rgb, 1.0));
    }
  }
}

fn sampleTentMip(normUv: vec2f, activeW: u32, activeH: u32, mip: u32) -> vec3f {
  let mipDim = max(vec2f(textureDimensions(srcTex, i32(mip))), vec2f(1.0));
  let invDim = 1.0 / mipDim;
  let actSize = min(vec2f(f32(activeW), f32(activeH)), mipDim);
  let lo = invDim * 0.5;
  let hi = max(lo, (actSize - vec2f(0.5)) * invDim);
  let uv = clamp(normUv * (actSize * invDim), lo, hi);
  let off = invDim * 1.0;
  let lod = f32(mip);
  let c = textureSampleLevel(srcTex, linSamp, uv, lod).rgb * 0.40;
  let d0 = textureSampleLevel(srcTex, linSamp, clamp(uv + vec2f(-off.x, -off.y), lo, hi), lod).rgb;
  let d1 = textureSampleLevel(srcTex, linSamp, clamp(uv + vec2f( off.x, -off.y), lo, hi), lod).rgb;
  let d2 = textureSampleLevel(srcTex, linSamp, clamp(uv + vec2f(-off.x,  off.y), lo, hi), lod).rgb;
  let d3 = textureSampleLevel(srcTex, linSamp, clamp(uv + vec2f( off.x,  off.y), lo, hi), lod).rgb;
  return max(c + (d0 + d1 + d2 + d3) * 0.15, vec3f(0.0));
}

// Single-pass multi-mip tent combine into quarter-res spread texture (outMip0).
@compute @workgroup_size(8, 8, 1)
fn cs_bloom_upsample(@builtin(global_invocation_id) gid: vec3u) {
  let qW = bu.dims.x;
  let qH = bu.dims.y;
  if (gid.x >= qW || gid.y >= qH) { return; }
  let mipCount = bu.dims.z;
  let normUv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(f32(qW), f32(qH));

  let m0 = sampleTentMip(normUv, qW, qH, 0u);
  var m1 = m0;
  if (mipCount > 1u) {
    m1 = sampleTentMip(normUv, max(1u, (qW + 1u) >> 1u), max(1u, (qH + 1u) >> 1u), 1u);
  }
  var m2 = m1;
  if (mipCount > 2u) {
    m2 = sampleTentMip(normUv, max(1u, (qW + 3u) >> 2u), max(1u, (qH + 3u) >> 2u), 2u);
  }
  var m3 = m2;
  if (mipCount > 3u) {
    m3 = sampleTentMip(normUv, max(1u, (qW + 7u) >> 3u), max(1u, (qH + 7u) >> 3u), 3u);
  }

  let nightMask = bitcast<f32>(bu.dims.w);
  // Unit-sum multi-mip tent combine (1.00 across day, twilight, and night) so cs_bloom_upsample never amplifies
  // uniform bright fields; night shifts energy from unblurred m0 into m1..m3 for a smooth optical lamp halo while
  // composite.ts bloomGain remains the sole owner of overall day/night bloom strength.
  let dayCombined = m0 * 0.56 + m1 * 0.32 + m2 * 0.12;
  let nightCombined = m0 * 0.12 + m1 * 0.40 + m2 * 0.34 + m3 * 0.14;
  let combined = mix(dayCombined, nightCombined, clamp(nightMask, 0.0, 1.0));
  textureStore(outMip0, vec2i(gid.xy), vec4f(min(combined, vec3f(60000.0)), 1.0));
}
`

export function keep(gs: GlowState, from: GlowSource): { k: Kept; binds: GPUBindGroup[]; spdBaseBg: GPUBindGroup } {
  const srcAlloc = from.allocSize ?? from.size
  const bAlloc = from.bloomAllocSize ?? srcAlloc
  const bSize = from.bloomSize ?? from.size
  const alloc: readonly [number, number] = [
    Math.min(srcAlloc[0], Math.max(bAlloc[0], bSize[0])),
    Math.min(srcAlloc[1], Math.max(bAlloc[1], bSize[1])),
  ]
  const needGrow = !gs.kept || alloc[0] > gs.kept.alloc[0] || alloc[1] > gs.kept.alloc[1]
  if (needGrow) {
    const nextAlloc: readonly [number, number] = gs.kept
      ? fittedAllocationSize(gs.kept.alloc, alloc).size
      : [alloc[0], alloc[1]]
    const quarter: readonly [number, number] = [Math.max(1, Math.ceil(nextAlloc[0] / 4)), Math.max(1, Math.ceil(nextAlloc[1] / 4))]
    const mipCount = Math.min(4, Math.floor(Math.log2(Math.max(quarter[0], quarter[1]))) + 1)
    gs.kept?.pyrTex.destroy()
    gs.kept?.spreadTex.destroy()
    const pyrTex = gs.device.createTexture({
      label: `glow-bloom-pyr-${quarter[0]}x${quarter[1]}`,
      size: [quarter[0], quarter[1]],
      mipLevelCount: mipCount,
      format: gs.small,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const pyrAllView = pyrTex.createView({ baseMipLevel: 0, mipLevelCount: mipCount })
    const pyrMipViews = Array.from({ length: mipCount }, (_, m) => pyrTex.createView({ baseMipLevel: m, mipLevelCount: 1 }))
    const spreadTex = gs.device.createTexture({
      label: `glow-bloom-spread-${quarter[0]}x${quarter[1]}`,
      size: [quarter[0], quarter[1]],
      format: gs.small,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const spreadView = spreadTex.createView()
    const mipOrScratch = (m: number, slot: number) => m < mipCount ? pyrMipViews[m] : gs.spdScratchViews[slot]
    const spdMip0Bg = gs.device.createBindGroup({
      label: 'glow-bloom-spd-mip0-bg',
      layout: gs.bloomSpdBgl,
      entries: [
        { binding: 0, resource: { buffer: gs.bloomSpdUbo } },
        { binding: 1, resource: pyrMipViews[0] },
        { binding: 2, resource: gs.sampler },
        { binding: 3, resource: gs.spdScratchViews[0] },
        { binding: 4, resource: mipOrScratch(1, 1) },
        { binding: 5, resource: mipOrScratch(2, 2) },
        { binding: 6, resource: mipOrScratch(3, 3) },
      ],
    })
    const spdUpsampleBg = gs.device.createBindGroup({
      label: 'glow-bloom-upsample-bg',
      layout: gs.bloomSpdBgl,
      entries: [
        { binding: 0, resource: { buffer: gs.bloomSpdUbo } },
        { binding: 1, resource: pyrAllView },
        { binding: 2, resource: gs.sampler },
        { binding: 3, resource: spreadView },
        { binding: 4, resource: gs.spdScratchViews[0] },
        { binding: 5, resource: gs.spdScratchViews[1] },
        { binding: 6, resource: gs.spdScratchViews[2] },
      ],
    })
    gs.kept = {
      alloc: nextAlloc, quarter, mipCount, pyrTex, pyrAllView, pyrMipViews, spreadTex, spreadView,
      spdMip0Bg, spdUpsampleBg, spdBaseByView: new WeakMap(), bindsByTex: new WeakMap(),
    }
  }
  const k = gs.kept!
  let binds = k.bindsByTex.get(from.texture)
  if (!binds) {
    binds = [
      bind(gs, from.color, k.spreadView, gs.blocks[0]),
      bind(gs, k.spreadView, k.spreadView, gs.blocks[1]),
      bind(gs, k.spreadView, k.spreadView, gs.blocks[2]),
      bind(gs, from.color, k.spreadView, gs.blocks[3]),
    ]
    k.bindsByTex.set(from.texture, binds)
  }
  let spdBaseBg = k.spdBaseByView.get(from.color)
  if (!spdBaseBg) {
    const mipOrScratch = (m: number, slot: number) => m < k.mipCount ? k.pyrMipViews[m] : gs.spdScratchViews[slot]
    spdBaseBg = gs.device.createBindGroup({
      label: 'glow-bloom-spd-base-bg',
      layout: gs.bloomSpdBgl,
      entries: [
        { binding: 0, resource: { buffer: gs.bloomSpdUbo } },
        { binding: 1, resource: from.color },
        { binding: 2, resource: gs.sampler },
        { binding: 3, resource: k.pyrMipViews[0] },
        { binding: 4, resource: mipOrScratch(1, 0) },
        { binding: 5, resource: mipOrScratch(2, 1) },
        { binding: 6, resource: mipOrScratch(3, 2) },
      ],
    })
    k.spdBaseByView.set(from.color, spdBaseBg)
  }
  return { k, binds, spdBaseBg }
}
