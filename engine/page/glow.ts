// The last pass (#163, #165): Linear HDR bloom (Karis-averaged luminance extraction into persistent
// quarter/sixteenth float targets) + calibrated GT7 SDR mapping + lens vignette, grade, tint, and rain.
// Backing bloom targets grow-only so dynamic resolution (`steer`) causes zero GPU texture reallocations.
//
// The spells' own finishing (#226, after Small Magic's page.js, MIT): what the Cleave, a blast, a singularity and
// stopped time do to the whole picture (`PostFx`). It is a second shader module and pipeline, used only in a frame
// some effect is on: with none, or with no `fx` given, the plain pass below draws exactly as it always has.
import { DEPTH, shader, withShader, type Gpu, type Offscreen, BLOOM_DAY_MATTE_OVER, BLOOM_MATTE_KNEE, BLOOM_NIGHT_OVER, NEAR, FAR } from '../probe/gpu.ts'
import type { View } from './march.ts'
import {
  BRIGHT_ALBEDO_WGSL,
  DOF_BOKEH_WGSL,
  DOF_UNIFORM_BYTES,
  DOF_UNIFORM_FLOATS,
  isDofActive,
  isLookCompositeActive,
  isMotionBlurActive,
  LOOK_FRAG_WGSL,
  LOOK_UNIFORM_BYTES,
  LOOK_UNIFORM_FLOATS,
  MOTION_BLUR_WGSL,
  MOTION_TILE_K,
  MOTION_UNIFORM_BYTES,
  MOTION_UNIFORM_FLOATS,
  packLookUniforms,
  packMotionUniforms,
  type GlowLookInput,
} from './looks.ts'
import {
  createCombatOptics,
  isCombatOpticsActive,
  type CombatOpticsInput,
  type CombatOpticsPass,
  type CombatOpticsStats,
} from './combat-optics.ts'
import {
  createDrivingOptics,
  isDrivingOpticsActive,
  type DrivingOpticsInput,
  type DrivingOpticsPass,
  type DrivingOpticsStats,
} from './driving-optics.ts'
import {
  createAtmosphereOptics,
  isAtmosphereOpticsActive,
  type AtmosphereOpticsInput,
  type AtmosphereOpticsPass,
  type AtmosphereOpticsStats,
} from './atmosphere-optics.ts'
import { createComputePipeline, createComputePipelineAsync, createRenderPipeline, createRenderPipelineAsync } from './pipeline-registry.ts'
export type { DofSettings, GlowLookInput, HeroChassisMask, LookBuffers, LookThemeId, LookThemeSpec } from './looks.ts'
export type { CombatOpticsInput, CombatOpticsStats } from './combat-optics.ts'
export type { DrivingOpticsInput, DrivingOpticsStats } from './driving-optics.ts'
export type { AtmosphereOpticsInput, AtmosphereOpticsStats } from './atmosphere-optics.ts'

const query = typeof location === 'undefined' ? null : new URLSearchParams(location.search)
const tonemap = query?.get('tonemap')
const TONEMAP_ACES = tonemap === 'aces'
const GT7 = tonemap !== 'agx' && !TONEMAP_ACES
const ADAPT = query?.get('adapt') !== '0'
/** Base scene exposure before display mapping: keeps midday asphalt/shadows deep while holding sunlit whites & clouds crisp. */
const DAY_EXPOSURE = 1.08
const NIGHT_EXPOSURE = 0.65

/** 64-bin compute HDR log-luminance histogram auto-exposure (#1557).
 *  Locks sunlit SF daylight strictly inside the #1407 deadband (`adaptGain = 1.0`),
 *  while smoothly lifting dark tunnels/interiors (up to maxBoost) and clamping extreme glare. */
export const HIST_EXPOSURE_WGSL = /* wgsl */ `
struct HistU {
  // x: srcW, y: srcH, z: stride, w: flags (bit0 = reset, bit1 = enabled)
  dims: vec4u,
  // x: log2Min (-8.0), y: invLogSpan (1/12), z: lowPct (0.10), w: highPct (0.90)
  logRange: vec4f,
  // x: lockLo, y: lockHi, z: darkSlope, w: brightSlope
  lockBand: vec4f,
  // x: baseExposure, y: alphaDark, z: alphaBright, w: maxBoost
  adapt: vec4f,
}

@group(0) @binding(0) var<uniform> hu: HistU;
@group(0) @binding(1) var hdrPic: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> histBins: array<atomic<u32>, 64>;
// x: finalExposure (copied to bright/bloom/composite UBOs), y: adaptGain, z: avgLogLum, w: targetGain
@group(0) @binding(3) var<storage, read_write> eyeState: vec4f;

var<workgroup> localBins: array<atomic<u32>, 64>;
var<workgroup> sharedCounts: array<u32, 64>;

@compute @workgroup_size(16, 16, 1)
fn cs_hist_build(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lidx: u32,
) {
  if (lidx < 64u) {
    atomicStore(&localBins[lidx], 0u);
  }
  workgroupBarrier();

  let px = gid.xy * hu.dims.z;
  if (px.x < hu.dims.x && px.y < hu.dims.y) {
    let c = textureLoad(hdrPic, vec2i(px), 0).rgb;
    let lum = dot(c, vec3f(0.2126, 0.7152, 0.0722));
    // Reject NaN/Inf/negative pixels cleanly (NaN comparisons evaluate false in WGSL/IEEE-754).
    if (lum >= 0.0 && lum < 1e20) {
      let uv = (vec2f(px) + vec2f(0.5)) / max(vec2f(hu.dims.xy), vec2f(1.0));
      let d = uv - vec2f(0.5);
      let weight = select(1u, 2u, dot(d, d) < 0.09);
      var bin = 0u;
      if (lum > 1e-5) {
        let t = clamp((log2(lum) - hu.logRange.x) * hu.logRange.y, 0.0, 1.0);
        bin = min(63u, u32(t * 63.0 + 0.5));
      }
      atomicAdd(&localBins[bin], weight);
    }
  }

  workgroupBarrier();
  if (lidx < 64u) {
    let cnt = atomicLoad(&localBins[lidx]);
    if (cnt > 0u) {
      atomicAdd(&histBins[lidx], cnt);
    }
  }
}

@compute @workgroup_size(64, 1, 1)
fn cs_hist_reduce(@builtin(local_invocation_index) lid: u32) {
  // Atomically read and zero global histogram bins for the next frame (zero extra clear pass).
  sharedCounts[lid] = atomicExchange(&histBins[lid], 0u);
  workgroupBarrier();

  if (lid != 0u) { return; }

  let baseExp = clamp(select(1.08, hu.adapt.x, hu.adapt.x > 0.0 && hu.adapt.x < 100.0), 0.05, 16.0);
  if ((hu.dims.w & 2u) == 0u) {
    eyeState = vec4f(baseExp, 1.0, -1.5, 1.0);
    return;
  }

  var totalW = 0u;
  for (var i = 0u; i < 64u; i++) {
    totalW += sharedCounts[i];
  }
  if (totalW == 0u) {
    eyeState = vec4f(baseExp, 1.0, -1.5, 1.0);
    return;
  }

  let totalF = f32(totalW);
  let loCut = totalF * hu.logRange.z;
  let hiCut = totalF * hu.logRange.w;
  let logSpan = 1.0 / max(hu.logRange.y, 1e-6);

  var cum = 0.0;
  var weightedLogSum = 0.0;
  var weightedSum = 0.0;
  for (var b = 0u; b < 64u; b++) {
    let w = f32(sharedCounts[b]);
    let nextCum = cum + w;
    let take = max(0.0, min(nextCum, hiCut) - max(cum, loCut));
    if (take > 0.0) {
      let binLogL = hu.logRange.x + (f32(b) / 63.0) * logSpan;
      weightedLogSum += take * binLogL;
      weightedSum += take;
    }
    cum = nextCum;
  }

  let avgLogLum = select(-1.5, weightedLogSum / weightedSum, weightedSum > 1e-4);

  // Neutral deadband locks sunlit SF daylight strictly to 1.000x baseExposure (#1407).
  var evDelta = 0.0;
  if (avgLogLum < hu.lockBand.x) {
    evDelta = (hu.lockBand.x - avgLogLum) * hu.lockBand.z;
  } else if (avgLogLum > hu.lockBand.y) {
    evDelta = (hu.lockBand.y - avgLogLum) * hu.lockBand.w;
  }
  let rawTarget = exp2(clamp(evDelta, -2.0, 2.0));
  let maxBoost = clamp(hu.adapt.w, 1.0, 3.0);
  let targetGain = clamp(select(1.0, rawTarget, rawTarget >= 0.0 && rawTarget < 1e6), 0.78, maxBoost);

  let prevRaw = eyeState.y;
  let isReset = (hu.dims.w & 1u) != 0u;
  let prevValid = !isReset && (prevRaw >= 0.5 && prevRaw <= 4.0);
  let prevGain = select(targetGain, prevRaw, prevValid);

  let alpha = select(hu.adapt.z, hu.adapt.y, targetGain > prevGain);
  let nextGainRaw = mix(prevGain, targetGain, clamp(alpha, 0.0, 1.0));
  let nextGain = clamp(select(1.0, nextGainRaw, nextGainRaw >= 0.5 && nextGainRaw <= 4.0), 0.78, maxBoost);
  let finalExp = clamp(baseExp * nextGain, 0.05, 16.0);
  eyeState = vec4f(finalExp, nextGain, avgLogLum, targetGain);
}
`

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
  let off = invDim * 0.75;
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
  var combined = m0 * 0.72 + m1 * 0.22 + m2 * 0.06;
  if (nightMask > 0.0) {
    combined += (m2 * 0.40 + m3 * 0.60) * (0.62 * nightMask);
  }
  textureStore(outMip0, vec2i(gid.xy), vec4f(min(combined, vec3f(60000.0)), 1.0));
}
`

/** What every pass of this file starts with: the picture, the uniforms, the triangle that covers the view. */
const HEAD = /* wgsl */ `@group(0) @binding(0) var picture: texture_2d<f32>;
@group(0) @binding(1) var smooth_: sampler;
@group(0) @binding(2) var spread: texture_2d<f32>;
struct U {
  step: vec2f,      // texel step (in bright/blur/down), or grade (sat, contrast) in last
  strength: f32,    // night factor in bright, bloom gain in plain/last
  pad: f32,         // drive energy (0..1) in last
  tint: vec4f,      // rgb realm tint, a = drift (-1..1) in last
  uvMax: vec2f,     // active sub-rect UV extent of picture
  uvClamp: vec2f,   // max safe sample UV inside picture's active sub-rect
  spreadMax: vec2f, // active sub-rect UV extent of spread (last)
  extra: vec2f,     // x = rcasEffSharp, y = exposure (byte offset 60, copied by meter)
  rain: vec4f,      // x = aspect (srcW/srcH), y = time, z = rainStrength, w = under cover
  srcStep: vec4f,   // xy = active depth size when scoped, zw = 1/allocW, 1/allocH (for RCAS cardinal taps)
}
@group(0) @binding(3) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: Out;
  out.pos = vec4f(p * 2.0 - 1.0, 0.5, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

`

/** From linear light to what a screen shows. */
const TONE = /* wgsl */ `// Troy Sobotka's AgX (fast 6th-order polynomial sigmoid with inset/outset matrices and subtle punchy look).
// Output is already sRGB display-encoded [0..1] (ready for bgra8unorm swapchain).
const AGX_INSET = mat3x3f(
  vec3f(0.842479062253094,  0.0423282422610123, 0.0423756549057051),
  vec3f(0.0784335999999992, 0.878468636469772,  0.0784336),
  vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
);
const AGX_OUTSET = mat3x3f(
  vec3f( 1.19687900512017,   -0.0528968517574562, -0.0529716355144438),
  vec3f(-0.0980208811401368,  1.15190312990417,   -0.0980434501171241),
  vec3f(-0.0990297440797205, -0.0989611768448433,  1.15107367264116)
);
fn agxDefaultContrastApprox(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}
fn agxLook(val: vec3f) -> vec3f {
  // Neutral-saturation AgX CDL look (slope 1.015, power 1.56, sat 1.00): deepens the dark shadow toe and asphalt
  // while leaving hour-dependent grade as the single saturation control (no double-saturation).
  return pow(max(val * 1.015, vec3f(0.0)), vec3f(1.56));
}
fn tonemapAgX(color: vec3f) -> vec3f {
  let minEv = -12.47393;
  let maxEv = 4.026069;
  var val = AGX_INSET * max(color, vec3f(0.0));
  val = clamp(log2(max(val, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv));
  val = (val - minEv) / (maxEv - minEv);
  val = agxDefaultContrastApprox(val);
  val = agxLook(val);
  val = AGX_OUTSET * val;
  return clamp(val, vec3f(0.0), vec3f(1.0));
}
fn tonemapAces(color: vec3f) -> vec3f {
  let x = max(color, vec3f(0.0));
  let y = clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
  return pow(y, vec3f(0.4545));
}

`

// SDR variant of Polyphony Digital's SIGGRAPH 2025 Color Volume Mapping (license in NOTICE).
// Linear sRGB -> cube-root LMS, where Oklab is a linear transform. The neutral axis is (L,L,L):
// scaling both opponent channels equally therefore needs neither the a/b rows nor their inverse.
const GT7_WGSL = /* wgsl */ `
fn rootLms(rgb: vec3f) -> vec3f {
  let lms = mat3x3f(vec3f(.41222147,.21190350,.08830246),
                    vec3f(.53633254,.68069955,.28171884),
                    vec3f(.05144599,.10739696,.62997870)) * rgb;
  return pow(lms, vec3f(1.0/3.0));
}
fn tonemapGt7(rgb: vec3f) -> vec3f {
  let x = max(rgb, vec3f(0));
  const mid = 0.538;
  const linearEnd = 0.444;
  const k = (1.0-linearEnd) / (1.0-0.25);
  let toeX = min(x, vec3f(mid));
  let toe = mix(mid * pow(toeX / mid, vec3f(1.28)), toeX, smoothstep(vec3f(0), vec3f(mid), toeX));
  let shoulder = linearEnd + k * (1.0 - exp((linearEnd - x) / k));
  let skew = select(toe, shoulder, x >= vec3f(linearEnd));
  let src = rootLms(x);
  const lightness = vec3f(.21045426,.79361779,-.00407205);
  let L = dot(src, lightness);
  let mappedL = dot(rootLms(skew), lightness);
  let roots = mappedL + (src - L) * (1.0 - smoothstep(.98, 1.16, L));
  let scaled = mat3x3f(vec3f(4.07674166,-1.268438,.00419609),
                       vec3f(-3.30771159,2.6097574,-.70341861),
                       vec3f(.23096993,-.34131940,1.69906252)) * (roots * roots * roots);
  let y = clamp(mix(skew, scaled, .6), vec3f(0), vec3f(1));
  return select(12.92*y, 1.055*pow(y,vec3f(1.0/2.4))-.055, y > vec3f(.0031308));
}
`
/**
 * The picture's display transform alone, defining `fn displayColor(x: vec3f) -> vec3f` (#1360): the hardware UI pass
 * (hw-ui/) maps the light it refracts through glass with it, so the world seen through a panel is the world around it.
 */
export const DISPLAY_TRANSFORM_WGSL = TONE + (GT7 ? GT7_WGSL : '') + `
fn displayColor(x: vec3f) -> vec3f { return ${GT7 ? 'tonemapGt7' : TONEMAP_ACES ? 'tonemapAces' : 'tonemapAgX'}(x); }
`

const DISPLAY = TONE + (GT7 ? GT7_WGSL : '') + `
override RCAS: bool = false;
override RAIN: bool = false;
override SCOPE: bool = false;
@group(0) @binding(4) var scopeDepth: texture_depth_2d;

// Bend the resolved picture, including its bloom. The HUD etching stays in screen
// space. Radii match the eyepiece in vmin, even on a portrait or ultrawide display.
fn lensRadius(delta: vec2f) -> f32 {
  return length(delta * vec2f(u.rain.x, 1.0)) / min(u.rain.x, 1.0);
}
fn lensUv(uv: vec2f) -> vec2f {
  if (!SCOPE) { return uv; }
  let d = uv - 0.5;
  let edge = smoothstep(0.19, 0.64, lensRadius(d));
  return uv - d * (0.052 * edge * edge);
}

fn lensEdge(uv: vec2f) -> f32 {
  return smoothstep(0.24, 0.58, lensRadius(uv - 0.5));
}
fn lensFalloff(edge: f32) -> f32 {
  return 1.0 - 0.32 * edge * edge;
}

// RGB and the amount of softness, so dispersion can taper on defocused edges.
fn lensFocus(uv: vec2f, sharp: vec3f) -> vec4f {
  if (!SCOPE) { return vec4f(sharp, 0.0); }
  let radius = lensRadius(uv - 0.5);
  let lo = u.srcStep.zw * 0.5;
  let hi = u.uvClamp;
  let q = uv * u.uvMax;
  var col = sharp;
  // Undo the perspective depth scale (10 cells per metre). The offset
  // cancels on subtraction. A larger difference in reciprocal metres gives a
  // wider blur, with a sharp band around the focus plane and the optical axis.
  const inverseMetres = 10.0 / ${NEAR.toFixed(8)};
  let dims = vec2i(u.srcStep.xy);
  let z = textureLoad(scopeDepth, clamp(vec2i(uv * u.srcStep.xy), vec2i(0), dims - 1), 0);
  let focus = textureLoad(scopeDepth, dims / 2, 0);
  let blur = smoothstep(0.001, 0.015, abs(z - focus) * inverseMetres) * smoothstep(0.025, 0.12, radius);
  if (blur > 0.01) {
    // Scale with the active picture, down to a one-texel sampling floor.
    let size = u.uvMax / u.srcStep.zw;
    let step = u.srcStep.zw * max(1.0, min(size.x, size.y) / 720.0) * blur;
    let dx = step * vec2f(1.2, 0.55);
    let dy = step * vec2f(-0.55, 1.2);
    let soft = textureSampleLevel(picture, smooth_, clamp(q + dx, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q - dx, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q + dy, lo, hi), 0.0).rgb
             + textureSampleLevel(picture, smooth_, clamp(q - dy, lo, hi), 0.0).rgb;
    col = mix(col, soft * 0.25, blur * 0.8);
  }
  return vec4f(col, blur);
}

fn lensColor(uv: vec2f, sharp: vec3f) -> vec3f {
  if (!SCOPE) { return sharp; }
  let focused = lensFocus(uv, sharp);
  var col = focused.rgb;
  // Dispersion increases smoothly toward the rim. Keep the center channel
  // aligned with the geometric image, and fade all channels into the housing.
  let edge = lensEdge(uv);
  if (edge > 0.001) {
    let offset = (uv - 0.5) * u.uvMax * (0.004 * edge);
    let q = uv * u.uvMax;
    let lo = u.srcStep.zw * 0.5;
    let hi = u.uvClamp;
    let red = textureSampleLevel(picture, smooth_, clamp(q + offset, lo, hi), 0.0).r;
    let blue = textureSampleLevel(picture, smooth_, clamp(q - offset, lo, hi), 0.0).b;
    col = mix(col, vec3f(red, col.g, blue), edge * (1.0 - 0.65 * focused.a));
  }
  return max(col, vec3f(0.0)) * lensFalloff(edge);
}


fn displayColor(x: vec3f) -> vec3f { return ${GT7 ? 'tonemapGt7' : TONEMAP_ACES ? 'tonemapAces' : 'tonemapAgX'}(x); }
// Triangular interleaved gradient noise dither (±0.5/255) before 8-bit swapchain quantization.
fn dither8Bit(p: vec2f) -> f32 {
  let n = fract(52.9829189 * fract(dot(floor(p), vec2f(0.06711056, 0.00583715))));
  let tri = n * 2.0 - 1.0;
  let r = sign(tri) * (1.0 - sqrt(max(1.0 - abs(tri), 0.0)));
  return r * (0.5 / 255.0);
}
fn rcasKarisFwd(c: vec3f) -> vec3f {
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return c / (1.0 + y);
}
fn rcasKarisInv(c: vec3f) -> vec3f {
  let y = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return c / max(1.0 - y, 1e-4);
}
fn rcasPercFwd(c: vec3f) -> vec3f {
  return sqrt(max(rcasKarisFwd(c), vec3f(0.0)));
}
fn rcasPercInv(p: vec3f) -> vec3f {
  let q = max(p, vec3f(0.0));
  return rcasKarisInv(q * q);
}
fn rcasYcocgLuma(c: vec3f) -> f32 {
  return 0.25 * c.r + 0.5 * c.g + 0.25 * c.b;
}
// Single-tap scene fetch when RCAS == false, or 5-tap perceptual-space AMD FidelityFX RCAS when RCAS == true (#1182).
fn sampleScene(picUv: vec2f, srcLo: vec2f, srcHi: vec2f) -> vec3f {
  let cLin = max(textureSampleLevel(picture, smooth_, picUv, 0.0).rgb, vec3f(0.0));
  if (!RCAS) { return cLin; }
  let effSharp = clamp(u.extra.x, 0.0, 1.0);
  if (effSharp <= 1e-4) { return cLin; }
  let stepUv = u.srcStep.zw;
  let nLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0, -stepUv.y), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let sLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(0.0,  stepUv.y), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let wLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f(-stepUv.x, 0.0), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let eLin = max(textureSampleLevel(picture, smooth_, clamp(picUv + vec2f( stepUv.x, 0.0), srcLo, srcHi), 0.0).rgb, vec3f(0.0));
  let c = rcasPercFwd(cLin);
  let n = rcasPercFwd(nLin);
  let s = rcasPercFwd(sLin);
  let w = rcasPercFwd(wLin);
  let e = rcasPercFwd(eLin);
  let min5 = min(c, min(min(n, s), min(w, e)));
  let max5 = max(c, max(max(n, s), max(w, e)));
  let limLo = min5 / max(4.0 * max5, vec3f(1e-4));
  let limHi = (vec3f(1.0) - max5) / max(4.0 * (vec3f(1.0) - min5), vec3f(1e-4));
  let minLo = min(limLo.r, min(limLo.g, limLo.b));
  let minHi = min(limHi.r, min(limHi.g, limHi.b));
  let peak = -min(minLo, minHi);
  let lC = rcasYcocgLuma(c);
  let lN = rcasYcocgLuma(n);
  let lS = rcasYcocgLuma(s);
  let lW = rcasYcocgLuma(w);
  let lE = rcasYcocgLuma(e);
  let lMin = min(lC, min(min(lN, lS), min(lW, lE)));
  let lMax = max(lC, max(max(lN, lS), max(lW, lE)));
  let nz = 0.25 * (lN + lS + lW + lE) - lC;
  let noiseRatio = clamp(abs(nz) / max(lMax - lMin, 1e-4), 0.0, 1.0);
  let noiseDamp = 1.0 - 0.35 * smoothstep(0.65, 1.0, noiseRatio);
  let lobe = max(peak, -0.1875) * effSharp * noiseDamp;
  let sharpened = ((n + s + w + e) * lobe + c) / (1.0 + 4.0 * lobe);
  return rcasPercInv(clamp(sharpened, min5, max5));
}
fn rainChance(c: vec2i) -> f32 {
  var h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 83492791u);
  h = (h ^ (h >> 13u)) * 0x5bd1e995u;
  return f32((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
// Screen-space rain streaks folded into final composite behind override RAIN (#1182).
fn rainStreak(inUv: vec2f) -> vec3f {
  if (!RAIN) { return vec3f(0.0); }
  var strength = u.rain.z;
  if (u.rain.w > 0.0) {
    // Under a roof, hide the near streaks but leave lighter rain in the distance.
    // Reversed depth is 1 / distance in cells. Fade in over 14–25 metres.
    let at = min(vec2i(inUv * u.srcStep.xy), vec2i(u.srcStep.xy) - 1);
    let z = textureLoad(scopeDepth, at, 0);
    // On the underside of a deck the surface recedes down the image.
    let below = textureLoad(scopeDepth, min(at + vec2i(0, 2), vec2i(u.srcStep.xy) - 1), 0);
    strength *= select(0.0, 0.45 * (1.0 - smoothstep(1.0 / 250.0, 1.0 / 140.0, z)), below >= z - 0.000002);
  }
  let uv = inUv * vec2f(u.rain.x, 1.0);
  var fall = 0.0;
  for (var layer = 0; layer < 2; layer++) {
    let across = (uv.x + uv.y * 0.07) * (110.0 + 90.0 * f32(layer));
    let h = rainChance(vec2i(i32(floor(across)), layer + 3));
    let along = fract(uv.y * (1.1 + 0.6 * h) - u.rain.y * (2.4 + 1.6 * h) + h * 9.0);
    fall += step(0.55, fract(h * 13.0)) * smoothstep(0.1, 0.0, along) * smoothstep(0.5, 0.2, abs(fract(across) - 0.5));
  }
  return vec3f(0.55, 0.62, 0.72) * fall * strength;
}
`

const LAST_RGB = /* wgsl */ `
fn lastRgb(in: Out) -> vec3f {
  let d = in.uv - 0.5;
  let srcLo = max(vec2f(0.0005), u.srcStep.zw * 0.5);
  let srcHi = max(srcLo, u.uvClamp);
  let sprHi = max(vec2f(0.0005), u.spreadMax - vec2f(0.001));
  let uv = lensUv(in.uv);
  let baseUv = clamp(uv * u.uvMax, srcLo, srcHi);
  let c = lensColor(uv, sampleScene(baseUv, srcLo, srcHi));

  // Expose scene into working HDR space, add linear HDR bloom, then gentle vignette before tonemapping.
  // Per-object & camera motion blur belongs exclusively to the depth-aware velocity-tile pass in looks.ts.
  let energy = u.pad;
  var exposed = c * u.extra.y;
  let bloom = max(textureSampleLevel(spread, smooth_, clamp(uv * u.spreadMax, vec2f(0.0005), sprHi), 0.0).rgb, vec3f(0.0));
  exposed += bloom * u.strength;
  // Gentle lens vignette in linear space (tightens subtly at high speed without crushing night corners).
  exposed *= max(0.0, 1.0 - dot(d, d) * (0.26 + energy * 0.10));

  // Tonemap linear HDR -> sRGB display space.
  var outCol = displayColor(exposed);

  // Hour-dependent subtle colour/contrast grade, realm tint, and 8-bit triangular dither.
  outCol = mix(vec3f(dot(outCol, vec3f(0.3, 0.59, 0.11))), outCol, u.step.x);
  outCol = mix(outCol, outCol * outCol * (3.0 - 2.0 * outCol), u.step.y);
  return clamp(outCol * u.tint.rgb + vec3f(dither8Bit(in.pos.xy)), vec3f(0.0), vec3f(1.0));
}
`

const PORTAL_CODE = /* wgsl */ `${HEAD}${DISPLAY}${LAST_RGB}
@group(1) @binding(0) var maskTex: texture_2d<f32>;
@group(1) @binding(1) var<uniform> maskU: vec4f;
@fragment fn lastPortal(in: Out) -> @location(0) vec4f {
  let rgb = lastRgb(in);
  let mLo = vec2f(0.0005);
  let mUv = clamp(lensUv(in.uv) * maskU.xy, mLo, max(mLo, maskU.zw));
  let a = clamp(textureSampleLevel(maskTex, smooth_, mUv, 0.0).r, 0.0, 1.0);
  return vec4f(min(vec3f(1.0), rgb * a + rainStreak(in.uv)), a);
}
// Multiplicative portal cutout pass (loadOp: 'load') so active Look Themes or FX passes never drop skyscraper portals (#1491).
@fragment fn applyPortalMask(in: Out) -> @location(0) vec4f {
  let mLo = vec2f(0.0005);
  let mUv = clamp(lensUv(in.uv) * maskU.xy, mLo, max(mLo, maskU.zw));
  let a = clamp(textureSampleLevel(maskTex, smooth_, mUv, 0.0).r, 0.0, 1.0);
  return vec4f(0.0, 0.0, 0.0, a);
}
`

const codeOf = (useF16: boolean) => /* wgsl */ `${useF16 ? 'enable f16;\n' : ''}
${HEAD}// Soft-knee bloom extraction in exposed linear HDR space.
fn softBloom(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let br = max(c.r, max(c.g, c.b));
  let soft = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  let rq = (soft * soft) / max(4.0 * knee, 1e-5);
  let contrib = max(rq, br - threshold) / max(br, 1e-5);
  return c * contrib;
}

// Karis-averaged 4-tap downsample from Linear HDR scene: extracts luminance > threshold with 1 / (1 + luma)
// weighting to suppress sub-pixel specular/lamp firefly flicker.
@fragment fn bright(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = u.step * 0.5;
  let hi = max(lo, u.uvClamp);
  let exposure = u.extra.y;
  let nightMask = min(u.strength * 1.45, 1.0);
  // This pass cannot tell a sunlit wall from a lamp, so by day it keeps the matte threshold (#810, probe/gpu.ts).
  let threshold = mix(${BLOOM_DAY_MATTE_OVER.toFixed(3)}, ${BLOOM_NIGHT_OVER.toFixed(3)}, nightMask);
  let knee = ${BLOOM_MATTE_KNEE.toFixed(3)};
  var sum = vec3f(0.0);
  var wSum = 0.0;
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * u.step * 2.0, lo, hi);
    let raw = max(textureSampleLevel(picture, smooth_, suv, 0.0).rgb, vec3f(0.0));
    let exposed = min(raw * exposure, vec3f(20.0));
    let rawBloom = softBloom(exposed, threshold, knee);
    let b = rawBloom / (1.0 + luma(rawBloom) * 0.05);
    let w = 1.0 / (1.0 + luma(b) * 0.08);
    sum += b * w;
    wSum += w;
  }
  return vec4f(sum / max(wSum, 1e-5), 1.0);
}

// Quarter-size downsample of the bloom pyramid (clamped inside active sub-rect).
@fragment fn down(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = u.step * 0.5;
  let hi = max(lo, u.uvClamp);
  ${useF16 ? 'var sum = vec3<f16>(0.0h);' : 'var sum = vec3f(0.0);'}
  for (var k = 0; k < 4; k++) {
    let suv = clamp(base + (vec2f(f32(k & 1), f32(k >> 1)) - 0.5) * u.step * 2.0, lo, hi);
    let c = min(max(textureSampleLevel(picture, smooth_, suv, 0.0).rgb, vec3f(0.0)), vec3f(60000.0));
    ${useF16 ? 'sum += vec3<f16>(c);' : 'sum += c;'}
  }
  return vec4f(vec3f(sum) * 0.25, 1.0);
}

// Upsample/add wide bloom onto near bloom.
@fragment fn plain(in: Out) -> @location(0) vec4f {
  let suv = clamp(in.uv * u.uvMax, vec2f(0.0), u.uvClamp);
  return vec4f(textureSampleLevel(picture, smooth_, suv, 0.0).rgb * u.strength, 1.0);
}

// Separable 9-tap Gaussian blur (5 bilinear taps), clamped inside the active sub-rect so unused texels never bleed.
@fragment fn blur(in: Out) -> @location(0) vec4f {
  let base = in.uv * u.uvMax;
  let lo = abs(u.step) * 0.5;
  let hi = max(lo, u.uvClamp);
  ${useF16
    ? `var sum = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0))) * 0.227h;
  for (var k = 1; k < 3; k++) {
    let off = u.step * select(3.2308, 1.3846, k == 1);
    let w = select(0.07h, 0.316h, k == 1);
    let a = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base + off, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0)));
    let b = vec3<f16>(min(max(textureSampleLevel(picture, smooth_, clamp(base - off, lo, hi), 0.0).rgb, vec3f(0.0)), vec3f(60000.0)));
    sum += (a + b) * w;
  }
  return vec4f(vec3f(sum), 1.0);`
    : `var sum = textureSampleLevel(picture, smooth_, clamp(base, lo, hi), 0.0).rgb * 0.227;
  for (var k = 1; k < 3; k++) {
    let off = u.step * select(3.2308, 1.3846, k == 1);
    let w = select(0.07, 0.316, k == 1);
    sum += (textureSampleLevel(picture, smooth_, clamp(base + off, lo, hi), 0.0).rgb + textureSampleLevel(picture, smooth_, clamp(base - off, lo, hi), 0.0).rgb) * w;
  }
  return vec4f(sum, 1.0);`}
}

${DISPLAY}${LAST_RGB}@fragment fn last(in: Out) -> @location(0) vec4f {
  return vec4f(min(vec3f(1.0), lastRgb(in) + rainStreak(in.uv)), 1.0);
}
`

const FX = /* wgsl */ `
// ── The spells' own finishing (#226): what the Cleave, a blast and stopped time do to the whole picture ──
// Ported from Small Magic (MIT): page.js and sigil.js. Its picture is measured with y up; this pass's uv has y down:
// vUv below is turned once, at the top, and every sample goes through scene().
struct Fx {
  size: vec4f,     // the picture's size in pixels; the depth's active part as a share of its texture
  camF: vec4f,     // forward; tan of half the view's height
  camR: vec4f,     // right; width over height
  camU: vec4f,     // up; 1 if there is depth to read
  cutLine: vec4f,  // the Cleave's line on the picture: its two ends (0 to 1, y up)
  cutFx: vec4f,    // which beat of the instant (0 none, 1 to 4); how far into it; how much of the circle is written; colours parting
  cutDraw: vec4f,  // focus (aimed and drawn); which side of the line is above the cut (1 or -1); the 30 Hz frame; the circle round the view (0 none, 1 written, 2 gold, 3 indigo)
  cutStep: vec4f,  // how far the picture is parted; the pale day after; the rings' size (cells); their age (s, 0 none)
  cutC: vec4f,     // the middle of the cut from the eye (cells); 1 if the ball of glass is wanted
  cutN: vec4f,     // the cut's own sheet (which way it faces)
  cutM: vec4f,     // the way from the eye to the cut's middle
  dome: vec4f,     // where that middle is on the picture
  seamO: vec4f,    // the eye the cut was made from, from this eye (cells); how hot the seam still is
  seamN: vec4f,    // the cut's sheet; the seam's half breadth (cells)
  seamA: vec4f,    // where the stroke began; the angle it spans
  seamB: vec4f,    // across it, in the sheet; how far it reaches (cells)
  doom: vec4f,     // how far the colour is drained; how much what is warm keeps its own; time wound back; how far out the wave of it has gone (9: all)
  doomCol: vec4f,  // what it is drained to; how much of its own colour is kept
  ink: vec4f,      // ink (1, -1, 0); white; a blast's light; unused
  shock: vec4f,    // a blast's ring on the picture: where, how far out (heights of the view), how strong
  hole: vec4f,     // a singularity on the picture: where, how wide its bending, how strongly there
  holeB: vec4f,    // its disc on the picture; how far off it is (cells along the eye's forward); how hard the view is drawn to it; its radius (cells)
}
@group(1) @binding(0) var<uniform> fx: Fx;
@group(1) @binding(1) var depths: texture_depth_2d;
@group(1) @binding(2) var runes: texture_2d<f32>;

const FX_NEAR = ${NEAR.toFixed(1)};
const FX_FAR = ${FAR.toFixed(1)};
const INDIGO = vec3f(0.055, 0.04, 0.12);
const VIOLET = vec3f(0.3, 0.22, 0.5);
const GOLD = vec3f(0.96, 0.84, 0.56);
const LIGHT = vec3f(1.0, 0.97, 0.88);

fn gmod(x: f32, y: f32) -> f32 { return x - y * floor(x / y); }
fn hash2(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(12.9898, 78.233))) * 43758.5453); }
fn vnoise(x: f32) -> f32 {
  let i = floor(x);
  var f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(hash2(vec2f(i, 1.7)), hash2(vec2f(i + 1.0, 1.7)), f);
}
// The picture at a place (0 to 1, y up), exposed: never off its edge, never off its active part.
fn scene(uv: vec2f) -> vec3f {
  let lo = max(vec2f(0.0005), u.srcStep.zw * 0.5);
  let hi = max(lo, u.uvClamp);
  let q = clamp(vec2f(uv.x, 1.0 - uv.y) * u.uvMax, lo, hi);
  return sampleScene(q, lo, hi) * u.extra.y;
}
// The same, softened by so many levels (the picture has one level only: a few taps round the place stand in for the rest).
fn sceneSoft(uv: vec2f, lod: f32) -> vec3f {
  let c = scene(uv);
  if (lod < 0.05) { return c; }
  let r = (exp2(lod) - 1.0) * 1.3 / fx.size.xy;
  return c * 0.28 + (scene(uv + r) + scene(uv - r) + scene(uv + vec2f(r.x, -r.y)) + scene(uv + vec2f(-r.x, r.y))) * 0.18;
}
// How far off what is seen at a place is, along the eye's forward (cells). With no depth to read, far.
fn depthAt(uv: vec2f) -> f32 {
  if (fx.camU.w < 0.5) { return 1.0e9; }
  let dims = vec2f(textureDimensions(depths)) * fx.size.zw;
  let p = vec2i(clamp(vec2f(uv.x, 1.0 - uv.y) * dims, vec2f(0.0), dims - vec2f(1.0)));
  let d = textureLoad(depths, p, 0);
  if (d <= 0.0) { return 1.0e9; }
  return FX_NEAR / d;
}
// The way the eye looks through a place of the picture.
fn rayAt(uv: vec2f) -> vec3f {
  let n = uv * 2.0 - 1.0;
  return normalize(fx.camF.xyz + fx.camR.xyz * (n.x * fx.camF.w * fx.camR.w) + fx.camU.xyz * (n.y * fx.camF.w));
}

// The circle a spell draws (Small Magic's sigil.js): one design, used wherever a spell writes itself. A rune from
// the atlas (8 by 4), a stroke never thinner than can be drawn, and the whole circle written from its rim inward.
fn sgGlyph(id: f32, uv: vec2f) -> f32 {
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return 0.0; }
  let g = gmod(floor(id), 32.0);
  return textureSampleLevel(runes, smooth_, (vec2f(gmod(g, 8.0), floor(g / 8.0)) + vec2f(uv.x, 1.0 - uv.y)) / vec2f(8.0, 4.0), 0.0).r;
}
fn sgLine(d: f32, w: f32, px0: f32) -> f32 {
  let px = max(px0, 1.0e-6);
  let ww = max(w, px * 0.75);
  return (1.0 - smoothstep(ww - px * 0.75, ww + px * 0.75, d)) * min(1.0, w / ww);
}
// c: -1 to 1 across the circle. sides: the corners of its figure. turn: how far its parts have turned. written: 0 to 1.
fn sigil(c: vec2f, sides: f32, turn: f32, written: f32, px: f32) -> f32 {
  let r = length(c);
  if (r > 1.0 || written <= 0.0) { return 0.0; }
  let a = atan2(c.y, c.x);
  let seg = 6.2832 / sides;
  var I = sgLine(abs(r - 0.972), 0.02, px) + sgLine(abs(r - 0.9), 0.006, px);
  let ta = (a + turn * 0.3) / 6.2832 * 96.0;
  I += sgLine(abs(fract(ta) - 0.5) / 96.0 * 6.2832 * r, 0.004, px) * step(0.908, r) * step(r, 0.927 + 0.022 * step(gmod(floor(ta), 8.0), 0.5));
  let k1 = (a + turn) / 6.2832 * 22.0;
  I += sgGlyph(floor(k1) * 5.0 + 3.0, vec2f(fract(k1) * 1.16 - 0.08, (r - 0.757) / 0.13));
  I += sgLine(abs(r - 0.742), 0.006, px);
  I += sgLine(abs(r - 0.705), 0.005, px) * step(0.36, fract((a - turn * 0.6) / 6.2832 * 30.0));
  let a2 = a - turn * 0.7;
  let f = floor(a2 / seg + 0.5);
  let al = a2 - f * seg;
  var am = a2 + seg * 0.5;
  am -= floor(am / seg + 0.5) * seg;
  let dR = length(r * vec2f(cos(al), sin(al)) - vec2f(0.66, 0.0));
  let clear = smoothstep(0.088, 0.1, dR) * step(r, 0.672);
  I += sgLine(abs(r * cos(am) - 0.66 * cos(seg * 0.5)), 0.006, px) * clear;
  var star = 9.0;
  var rose = 9.0;
  for (var j = -1; j <= 1; j++) {
    let aj = al + f32(j) * seg;
    let p = r * vec2f(cos(aj), sin(aj));
    if (sides > 3.5) { star = min(star, abs(p.x - 0.66 * cos(seg)) + step(seg, abs(aj)) * 9.0); }
    rose = min(rose, abs(length(p - vec2f(0.33, 0.0)) - 0.33));
  }
  if (sides < 3.5) { star = abs(r * cos(al) - 0.66 * cos(seg * 0.5)); }
  I += sgLine(star, 0.005, px) * clear * 0.9 + sgLine(rose, 0.004, px) * clear * step(0.37, r) * 0.55;
  let q = r * vec2f(cos(al), sin(al)) - vec2f(0.66, 0.0);
  I += sgLine(abs(dR - 0.088), 0.006, px) + sgGlyph(f * 7.0 + 11.0, vec2f(q.y, q.x) / 0.125 + 0.5) * step(dR, 0.08);
  I += sgLine(abs(r - 0.36), 0.007, px) + sgLine(abs(r - 0.335), 0.004, px) + sgLine(abs(r - 0.225), 0.005, px);
  let k2 = (a - turn * 1.3) / 6.2832 * 12.0;
  I += sgGlyph(floor(k2) * 3.0 + 17.0, vec2f(fract(k2) * 1.2 - 0.1, (r - 0.238) / 0.088));
  var a3 = a + turn * 1.1 + seg * 0.5;
  a3 -= floor(a3 / seg + 0.5) * seg;
  I += sgLine(abs(r * cos(a3) - 0.2 * cos(seg * 0.5)), 0.005, px) * step(r, 0.205);
  I += (1.0 - smoothstep(0.035, 0.05, r)) * 1.5 + sgLine(abs(r - 0.085), 0.004, px);
  var zone = 3.0;
  if (r > 0.89) { zone = 0.0; } else if (r > 0.69) { zone = 1.0; } else if (r > 0.345) { zone = 2.0; }
  let pz = clamp(written * 4.6 - zone, 0.0, 1.0);
  let af = fract(a / 6.2832 + 0.27 * zone + 0.5);
  return I * (step(af, pz) + (1.0 - step(1.0, pz)) * step(0.001, pz) * exp(-(af - pz) * (af - pz) * 1600.0) * 2.5);
}
// The rim of that circle alone: its two rings with the marks of a dial between them, its band of runes, and its
// broken ring. c: across the circle; r: how far out (it lies from 0.69 to 1).
fn sgBand(c: vec2f, r: f32, turn: f32, px: f32, rim: f32) -> f32 {
  let a = atan2(c.y, c.x);
  var I = sgLine(abs(r - 0.972), rim, px) + sgLine(abs(r - 0.9), 0.006, px);
  let ta = (a + turn * 0.3) / 6.2832 * 96.0;
  I += sgLine(abs(fract(ta) - 0.5) / 96.0 * 6.2832 * r, 0.004, px) * step(0.908, r) * step(r, 0.927 + 0.022 * step(gmod(floor(ta), 8.0), 0.5));
  let k1 = (a + turn) / 6.2832 * 22.0;
  I += sgGlyph(floor(k1) * 5.0 + 3.0, vec2f(fract(k1) * 1.16 - 0.08, (r - 0.757) / 0.13));
  I += sgLine(abs(r - 0.742), 0.006, px);
  I += sgLine(abs(r - 0.705), 0.005, px) * step(0.36, fract((a - turn * 0.6) / 6.2832 * 30.0));
  return I;
}
// The Cleave's rings lie in the world, round the middle of the cut, each in a sheet of its own (n: which way that
// sheet faces): where the eye's ray through a place of the picture meets it, from the eye, and how far that is from
// the middle (1e4: it does not).
struct Met { r: f32, p: vec3f }
fn cutR(uv: vec2f, n: vec3f) -> Met {
  let dir = rayAt(uv);
  let dn = dot(dir, n);
  if (abs(dn) < 1.0e-5) { return Met(1.0e4, vec3f(0.0)); }
  let t = dot(fx.cutC.xyz, n) / dn;
  if (t <= 0.0) { return Met(1.0e4, vec3f(0.0)); }
  let p = dir * t;
  return Met(length(p - fx.cutC.xyz), p);
}
// How bright a place of the picture is, brought into 0 to 1.5 or so, for finding its edges.
fn tone1(uv: vec2f) -> f32 { let l = luma(scene(uv)); return 1.5 * l / (1.0 + l); }

@fragment fn lastFx(in: Out) -> @location(0) vec4f {
  let vUv = lensUv(vec2f(in.uv.x, 1.0 - in.uv.y));
  let asp0 = vec2f(fx.camR.w, 1.0);
  let res = fx.size.xy;
  let hasDepth = fx.camU.w > 0.5;
  let zHere = depthAt(vUv);
  let fwd = fx.camF.xyz;
  var at = vUv;

  // A blast's ring in the air bends what is seen through it, and splits its colours a little.
  let sd = (vUv - fx.shock.xy) * asp0;
  let sl = length(sd);
  var bend = 0.0;
  if (fx.shock.w > 0.0) {
    let so = (sl - fx.shock.z) / (0.02 + fx.shock.z * 0.08);
    bend = exp(-so * so) * fx.shock.w;
    at -= (sd / max(sl, 1.0e-4)) / asp0 * bend * 0.035;
  }
  // A singularity has no light of its own: it is seen by what it does to the light from behind it, which is bent
  // round it. What stands nearer the eye than it does is left alone, and from there back the bending comes on by degrees.
  let hd = (vUv - fx.hole.xy) * asp0;
  let hl = length(hd);
  let holeOn = fx.hole.w > 0.0;
  let hback = select(0.0, step(fx.holeB.y, zHere), holeOn);
  if (holeOn && hl > fx.holeB.x) {
    let fall = 1.0 - smoothstep(fx.hole.z * 1.5, fx.hole.z * 6.0, hl);
    let hw = smoothstep(fx.holeB.y - 2.4 * fx.holeB.w, fx.holeB.y + 0.3 * fx.holeB.w, zHere);
    at = clamp(fx.hole.xy + hd * (1.0 - (fx.hole.z * fx.hole.z) / (hl * hl) * fall * fx.hole.w * hw) / asp0, vec2f(0.001), vec2f(0.999));
  }

  // The Cleave's line on the picture, and this place from its first end.
  let cAB = (fx.cutLine.zw - fx.cutLine.xy) * asp0;
  let cP = (vUv - fx.cutLine.xy) * asp0;
  let beat = fx.cutFx.x;
  let frame = fx.cutDraw.z;

  // After the cut: rings go out in the cut's own sheet, round its middle, each turned a little about the line of
  // the cut (as rings round a planet seen nearly from their own level); through them a ball of glass that bends all
  // that is seen through it and splits its colours. They are out in the world: whatever stands nearer hides them.
  var cutGold = 0.0;
  var cutBand = 0.0;
  var cutWave = 0.0;
  var cGap = 0.0;
  var domeRim = 0.0;
  var domeIn = 0.0;
  var cutSplitK = 0.16;
  var cutDisp = vec2f(0.0);
  let age = fx.cutStep.w;
  if (age > 0.0) {
    let ce = 0.003;
    let Dd = max(fx.cutStep.z, 60.0);
    // (they are there all at once, and for three frames all but still: only then do they burst outward, the glass with them)
    let cHold = 0.1;
    let bu = max(age - cHold, 0.0);
    let pop = 1.0 + 0.07 * min(age / cHold, 1.0);
    let kN = fx.cutN.xyz;
    let kM = fx.cutM.xyz;
    let kA = normalize(cross(kN, kM));
    if (bu > 0.0001 && fx.cutC.w > 0.5) {
      let dist = max(length(fx.cutC.xyz), 5.0);
      let dC = fx.cutC.xyz / dist;
      let dir = rayAt(vUv);
      let Rs = Dd * (0.3 + 7.5 * bu);
      let dv = (vUv - fx.dome.xy) * asp0;
      let dl = max(length(dv), 1.0e-4);
      let dn = dv / dl / asp0;
      if (Rs < dist) {
        let sa = Rs / dist;
        let ct = dot(dir, dC);
        var rho = 9.0;
        if (ct > 0.0) { rho = sqrt(max(1.0 - ct * ct, 0.0)) / sa; }
        if (rho < 1.0) {
          // (as it comes to fill the view its middle is drawn less large, or the whole picture would leap)
          let m0 = mix(0.58, 0.86, smoothstep(0.45, 1.0, sa));
          let m = m0 + (1.0 - m0) * rho * rho;
          let facet = (vnoise(atan2(dv.y, dv.x) * 9.0 + 3.0) - 0.5) * 0.36 * rho * (1.0 - rho);
          let rim = smoothstep(0.76, 0.96, rho) * (1.0 - smoothstep(0.96, 1.0, rho));
          cutDisp = (vUv - fx.dome.xy) * (1.0 - m) + dn * (facet * 0.12 - rim * 0.05);
          cutWave = 0.3 + 0.7 * rim;
          cutSplitK = 0.05 + 0.3 * rim;
          domeRim = smoothstep(0.93, 0.985, rho) * (1.0 - smoothstep(0.985, 1.0, rho)) * 0.5;
          domeIn = 1.0 - rho * rho;
        } else { cutDisp = -dn * 0.012 * exp(-(rho - 1.0) * 9.0); }
      } else {
        // (it has passed over the eye: the whole picture shudders, its colours parting toward its edges, and is still)
        let tw = bu - max((dist / Dd - 0.3) / 7.5, 0.0);
        let k = exp(-tw * 15.0);
        if (k > 0.01) {
          cutDisp = dn * 0.022 * k * sin(dl * 24.0 - tw * 90.0);
          cutWave = k * (0.35 + 1.3 * smoothstep(0.15, 0.9, dl));
          cutSplitK = 0.1 + 0.5 * smoothstep(0.25, 0.9, dl);
        }
      }
      // (never so far as to look off the edge of the picture: there it is turned back, as in a mirror)
      at -= cutDisp;
      at = 1.0 - abs(1.0 - abs(at));
    }
    // three of the circle's rims, one inside another, turning against each other, each at its own slant about the cut
    for (var i = 0; i < 3; i++) {
      let fi = f32(i);
      var tip = 0.06;
      if (i == 0) { tip = 0.2; } else if (i == 1) { tip = -0.13; }
      let Ni = normalize(kN * cos(tip) - kM * sin(tip));
      let h0 = cutR(vUv, Ni);
      let h1 = cutR(vUv + vec2f(ce, 0.0), Ni);
      let h2 = cutR(vUv + vec2f(0.0, ce), Ni);
      if (h0.r > 1.0e3 || h1.r > 1.0e3 || h2.r > 1.0e3) { continue; }
      let Ri = Dd * ((0.52 - 0.12 * fi) * pop + (7.4 - 2.2 * fi) * bu);
      let rn = h0.r / Ri;
      if (rn < 0.6 || rn > 1.03) { continue; }
      let gl = max(length(vec2f(h1.r - h0.r, h2.r - h0.r)) / ce, 1.0e-4);
      let rz = dot(h0.p, fwd);
      let seen = smoothstep(rz - 9.0, rz - 1.5, zHere);
      let rel = h0.p - fx.cutC.xyz;
      let cc = vec2f(dot(rel, kA), dot(rel, cross(Ni, kA)));
      let fadeI = smoothstep(0.0, 0.012, age) * (1.0 - smoothstep(0.85, 2.3, Ri / Dd)) * (1.0 - smoothstep(0.2, 0.4, bu)) * seen;
      let turn = (age * 5.0 + fi * 2.1) * select(1.0, -1.0, i == 1);
      cutGold = max(cutGold, sgBand(cc / Ri, rn, turn, gl / (res.y * Ri), 0.008) * fadeI * 0.92);
      // (a band of shade under each, broad, and broader for the outermost: ink laid on with the flat of the brush)
      cutBand = max(cutBand, smoothstep(0.6, 0.7, rn) * (1.0 - smoothstep(0.99, 1.03, rn)) * fadeI * select(0.7, 0.95, i == 0));
    }
    // and thin rings of light after them, broken, close about the cut on either side of it: far out they lie along it
    for (var i = 0; i < 5; i++) {
      let fi = f32(i);
      let h1r = hash2(vec2f(fi, 9.0));
      let h2r = hash2(vec2f(fi, 4.0));
      var tip = 0.15;
      if (i == 0) { tip = 0.035; } else if (i == 1) { tip = -0.06; } else if (i == 2) { tip = 0.095; } else if (i == 3) { tip = -0.028; }
      let Ni = normalize(kN * cos(tip) - kM * sin(tip));
      let h0 = cutR(vUv, Ni);
      let h1 = cutR(vUv + vec2f(ce, 0.0), Ni);
      let h2 = cutR(vUv + vec2f(0.0, ce), Ni);
      if (h0.r > 1.0e3 || h1.r > 1.0e3 || h2.r > 1.0e3) { continue; }
      let gl = max(length(vec2f(h1.r - h0.r, h2.r - h0.r)) / ce, 1.0e-4);
      let rz = dot(h0.p, fwd);
      let seen = smoothstep(rz - 9.0, rz - 1.5, zHere);
      let rel = h0.p - fx.cutC.xyz;
      let ang = atan2(dot(rel, cross(Ni, kA)), dot(rel, kA));
      let Ri = Dd * ((0.2 + 0.085 * fi) * pop + (8.6 - 1.5 * fi) * (0.85 + 0.3 * h1r) * bu);
      let px = abs(h0.r - Ri) / gl;
      let wpx = (0.001 + 0.0018 * h2r) * (0.5 + 1.0 * vnoise(ang * (3.0 + fi) + fi * 13.0));
      let gate = smoothstep(0.3, 0.5, vnoise(ang * (1.3 + 0.45 * fi) + fi * 7.3 + age * 2.0));
      let fadeI = smoothstep(0.0, 0.012, age) * (1.0 - smoothstep(1.5, 3.4, Ri / Dd)) * (1.0 - smoothstep(0.2, 0.42, bu)) * seen;
      cutGold = max(cutGold, exp(-(px * px) / (wpx * wpx)) * gate * fadeI * 0.8);
    }
  }

  // While it is aimed and drawn the eye is held on the middle of the view: the view opens wide, as through a wide
  // lens, and toward its edges goes dark and soft, its colours parting. (Dark, not pale: it is the dark that makes the middle shine.)
  let cFocus = fx.cutDraw.x;
  let cEdge = smoothstep(0.26, 0.92, length((vUv - 0.5) * asp0));
  let cLens = cFocus * 0.3;
  if (abs(cLens) > 0.001) {
    let lq = (at - 0.5) * asp0;
    at = 0.5 + lq * (1.0 - cLens * dot(lq, lq)) / (1.0 + cLens * 0.25) / asp0;
  }
  // The instant: the picture itself is cut. What is above the cut is lifted off it, by about as much as it will
  // really have risen by then, and what is below stays; only within the stroke's own length; and only what the cut
  // can reach, so the sky, and whatever stands right before the eye, are left whole.
  let parted = fx.cutStep.x;
  if (parted > 0.0) {
    let ld = normalize(cAB + vec2f(1.0e-5));
    let ln = vec2f(-ld.y, ld.x) * fx.cutDraw.y;
    let side = dot(cP, ln);
    let hh = dot(cP, ld) / max(length(cAB), 1.0e-4);
    let win = 1.0 - smoothstep(0.0, 0.1, max(-hh, hh - 1.0));
    var within = 1.0;
    if (hasDepth) { within = smoothstep(45.0, 65.0, zHere) * (1.0 - smoothstep(850.0, 950.0, zHere)); }
    let lift = 0.024 * parted * win * within;
    if (side > 0.0 && lift > 0.0002) {
      at -= (ln * lift + ld * lift * 0.15) / asp0;
      cGap = 1.0 - smoothstep(lift * 0.7, lift, side);
    }
  }
  // (in the dark of the instant the picture itself is knocked about: each beat it is somewhere else, and a little nearer or further)
  if (beat > 2.5 && beat < 3.5) {
    let jf = floor(frame);
    at += (vec2f(hash2(vec2f(jf, 1.0)), hash2(vec2f(jf, 2.0))) - 0.5) * vec2f(0.016, 0.012);
    at = 0.5 + (at - 0.5) * (1.0 - 0.03 * hash2(vec2f(jf, 3.0)));
  }
  at = clamp(at, vec2f(0.002), vec2f(0.998));
  let cLod = cEdge * cFocus * 2.4;
  var c = sceneSoft(at, cLod);
  if (SCOPE) {
    c = lensColor(vec2f(at.x, 1.0 - at.y), c / max(0.0001, u.extra.y)) * u.extra.y;
  }

  let energy = u.pad;

  // (the colours part toward the edge of the view: as it is aimed, and as it comes back from the instant)
  let cSplit = fx.cutFx.w + cFocus * cEdge * 2.6;
  if (cSplit > 0.0) {
    let fo = (vUv - 0.5) * min(cSplit, 2.6) * 0.009;
    c.r = sceneSoft(clamp(at + fo, vec2f(0.002), vec2f(0.998)), cLod).r;
    c.b = sceneSoft(clamp(at - fo, vec2f(0.002), vec2f(0.998)), cLod).b;
  }
  if (cFocus > 0.0) {
    c = mix(c, vec3f(luma(c)), cEdge * cFocus * 0.35) * (1.0 - cFocus * 0.86 * pow(cEdge, 1.25));
    c *= 1.0 + 0.1 * cFocus * (1.0 - cEdge);
  }
  if (abs(cutWave) > 0.002) {
    c.r = scene(clamp(1.0 - abs(1.0 - abs(at - cutDisp * cutSplitK)), vec2f(0.002), vec2f(0.998))).r;
    c.b = scene(clamp(1.0 - abs(1.0 - abs(at + cutDisp * cutSplitK)), vec2f(0.002), vec2f(0.998))).b;
    c += (0.5 + 0.5 * cos(6.2832 * (cutWave * 1.6 + vec3f(0.0, 0.33, 0.67)))) * abs(cutWave) * 0.07;
  }
  // (the ball of glass: a little light held in it, and a bright line round its edge)
  if (domeIn + domeRim > 0.0) { c = c * (1.0 + 0.1 * domeIn) + vec3f(1.0, 0.96, 0.86) * domeRim; }
  // (and for a moment after, the day is pale, as if the light had been knocked out of it)
  if (fx.cutStep.y > 0.0) { c = mix(c, vec3f(luma(c)) * 1.1 + vec3f(0.24, 0.2, 0.12), fx.cutStep.y * 0.3); }
  // Time wound back: the colours part, more toward the edge of the view, and the picture is drawn out along the way to its middle.
  if (fx.doom.z > 0.0) {
    let rd = at - 0.5;
    let off = rd * length(rd * asp0) * 0.03 * fx.doom.z;
    var acc = vec3f(0.0);
    for (var i = 0; i < 4; i++) {
      let k = f32(i) / 3.0;
      acc += vec3f(scene(at - off * (0.5 + k)).r, scene(at - off * k * 0.5).g, scene(at + off * (0.4 + k)).b);
    }
    c = mix(c, acc * 0.25, min(1.0, fx.doom.z * 1.4));
  }
  // (a singularity: all that is seen is drawn out toward it)
  if (fx.holeB.z > 0.0 && holeOn) {
    let toward = (fx.hole.xy - at) * fx.holeB.z;
    var acc = c;
    let hj = hash2(in.pos.xy + 3.0);
    for (var i = 0; i < 10; i++) { acc += scene(at + toward * (f32(i) + hj) * 0.1); }
    c = acc / 11.0;
  }
  if (bend > 0.01) { c.r = scene(at - (sd / max(sl, 1.0e-4)) / asp0 * bend * 0.012).r; }

  // The glow of bright things, as the plain pass adds it.
  let srcLo = vec2f(0.0005);
  let sprHi = max(srcLo, u.spreadMax - vec2f(0.001));
  let glowAt = vec2f(at.x, 1.0 - at.y);
  let bloom = max(textureSampleLevel(spread, smooth_, clamp(glowAt * u.spreadMax, srcLo, sprHi), 0.0).rgb, vec3f(0.0));
  c += bloom * u.strength;

  // The cut's seam, where the sheet of it meets whatever is there: white hot, then gold, cooling. Found from the
  // depth of what is seen: the world's own place, measured from the eye the cut was made from.
  if (fx.seamO.w > 0.001 && hasDepth && zHere < FX_FAR * 0.5) {
    let dir = rayAt(vUv);
    let t = zHere / max(dot(dir, fwd), 1.0e-4);
    let p = dir * t - fx.seamO.xyz;
    let off = abs(dot(p, fx.seamN.xyz));
    let pa = dot(p, fx.seamA.xyz);
    let pb = dot(p, fx.seamB.xyz);
    let ang = atan2(pb, pa);
    let out = length(vec2f(pa, pb));
    // (never thinner than a pixel and a half, however far off)
    let w = max(fx.seamN.w, t * fx.camF.w * 3.0 / res.y);
    let wedge = smoothstep(-0.012, 0.012, ang) * (1.0 - smoothstep(fx.seamA.w - 0.012, fx.seamA.w + 0.012, ang)) * (1.0 - smoothstep(fx.seamB.w * 0.94, fx.seamB.w, out)) * smoothstep(8.0, 30.0, out);
    let hot = exp(-(off * off) / (w * w)) * wedge * fx.seamO.w;
    let halo = exp(-off / (w * 3.5)) * wedge * fx.seamO.w;
    c += vec3f(1.0, 0.66, 0.24) * (2.4 * hot + 0.35 * halo) + vec3f(1.0, 0.96, 0.84) * 2.2 * hot * hot;
  }
  // the hole itself: nothing; with the last light that gets round it as a thin bright ring at its edge
  if (hback > 0.5) {
    let hpx = 1.5 / res.y;
    let ho = (hl - fx.holeB.x * 1.07) / (fx.holeB.x * 0.04 + hpx);
    c *= smoothstep(fx.holeB.x - hpx, fx.holeB.x + hpx, hl);
    c += (vec3f(3.4, 2.9, 2.4) * exp(-ho * ho) + vec3f(0.45, 0.25, 1.0) * exp(-max(hl - fx.holeB.x, 0.0) / (fx.holeB.x * 0.7)) * 0.3 * step(fx.holeB.x, hl)) * fx.hole.w;
  }
  // A great spell being gathered, or time stopped: the colour is drained from everything but what is warm (fire,
  // embers and red flowers keep theirs), out from the middle of the view as a wave when it is new.
  let dl = luma(c);
  let warm = fx.doom.y * smoothstep(0.25, 0.6, (c.r - c.b) / max(c.r, 0.001)) * smoothstep(0.0, 0.25, (c.r - c.g) / max(c.r, 0.001)) * smoothstep(0.015, 0.06, c.r);
  let fromMid = length((vUv - 0.5) * asp0);
  var reached = 1.0;
  if (fx.doom.w < 8.0) { reached = 1.0 - smoothstep(fx.doom.w - 0.2, fx.doom.w, fromMid); }
  c = mix(c, dl * fx.doomCol.rgb + c * fx.doomCol.w, fx.doom.x * (1.0 - smoothstep(3.0, 6.0, dl)) * (1.0 - 0.9 * warm) * reached);
  // (time stopping: the edge of that wave, as it goes out from the middle of the view)
  if (fx.doom.w < 8.0) {
    let wd = (fromMid - fx.doom.w) / 0.018;
    c += vec3f(1.0, 0.85, 0.55) * exp(-wd * wd) * 0.5 * (1.0 - fx.doom.w / 1.5);
  }
  // a blast's light is on everything: shade goes red-brown and the whole of what is seen is lifted toward its orange
  if (fx.ink.z > 0.0) { c = mix(c, c * vec3f(0.55, 0.25, 0.16), min(1.0, fx.ink.z * 1.2) * (1.0 - smoothstep(1.2, 2.6, dl))) + vec3f(1.0, 0.33, 0.08) * min(fx.ink.z, 1.2) * 0.6; }

  // Seen: the lens, the screen's range and the hour's grade, as the plain pass has them.
  let d = in.uv - 0.5;
  c *= max(0.0, 1.0 - dot(d, d) * (0.26 + energy * 0.10));
  var o = displayColor(c);
  o = mix(vec3f(dot(o, vec3f(0.3, 0.59, 0.11))), o, u.step.x);
  o = mix(o, o * o * (3.0 - 2.0 * o), u.step.y);

  // The instant a blast lands: ink. Black and white and nothing between, with rays from the place, then the same turned about.
  if (fx.ink.x != 0.0) {
    var k = smoothstep(0.3, 0.36, dot(o, vec3f(0.299, 0.587, 0.114)));
    let cell = floor(atan2(sd.y, sd.x) * 44.0);
    let ray = step(0.74, hash2(vec2f(cell, 3.0))) * smoothstep(0.3, 0.42, sl - 0.3 * hash2(vec2f(cell, 9.0)));
    // (and the burst itself: a hard disc of light at the place)
    k = max(k, 1.0 - smoothstep(0.0, 0.006, sl - select(0.13, 0.07, fx.ink.x > 0.0)));
    k = mix(k, 1.0 - k, ray);
    o = select(vec3f(1.0 - k), vec3f(k), fx.ink.x > 0.0);
  } else { o = mix(o, vec3f(1.0, 0.97, 0.9), fx.ink.y); }
  o *= 1.0 - 0.25 * fx.doom.x * pow(length(vUv - 0.5) * 1.25, 3.0);

  // (after the cut: the rings, written in gold, on a shade of their own so that they are read against a bright day)
  if (cutBand > 0.0) { o = mix(o, o * 0.42 + INDIGO * 0.5, min(cutBand * 0.72, 0.8)); }
  if (cutGold > 0.0) { o = mix(o, GOLD, min(cutGold, 1.0)); o += LIGHT * max(cutGold - 1.0, 0.0) * 0.5; }

  // The Cleave's instant, in its own beats (cleave.ts): (1) the day in two colours, indigo and gold, and light
  // spilling from the line; (2) a blink of light, all that is dark in indigo; (3) the dark: the world in indigo, its
  // edges drawn in gold, parted along the line with light in the gap and slivers of gold thrown from it; (4) the day
  // coming back through gold.
  if (beat > 0.5) {
    let lum = dot(o, vec3f(0.299, 0.587, 0.114));
    let ky = fx.cutFx.y;
    let fs = frame;
    let ff = floor(frame);
    // (what the view holds, as lines: where its light changes sharply)
    let px = 1.6 / res;
    let l1 = tone1(at + vec2f(px.x, 0.0));
    let l2 = tone1(at - vec2f(px.x, 0.0));
    let l3 = tone1(at + vec2f(0.0, px.y));
    let l4 = tone1(at - vec2f(0.0, px.y));
    let sobel = abs(l1 - l2) + abs(l3 - l4);
    let lines = smoothstep(0.3, 0.6, sobel);
    let ld = normalize(cAB + vec2f(1.0e-5));
    let ln = vec2f(-ld.y, ld.x);
    let side = dot(cP, ln);
    let hh = dot(cP, ld) / max(length(cAB), 1.0e-4);
    let win = 1.0 - smoothstep(0.0, 0.45, max(-hh, hh - 1.0));
    let core = (1.0 - smoothstep(0.0022, 0.006, abs(side))) * win;
    // (slivers: long thin splinters of light thrown off the line to both sides, lying mostly along it, further off
    // each frame; and here and there a four-pointed glint)
    var sliver = 0.0;
    for (var i = 0; i < 22; i++) {
      let fi = f32(i);
      let re = select(0.0, ff * 1.7, gmod(fi, 2.0) > 0.5);
      let h1 = hash2(vec2f(fi, 3.3 + re));
      let h2 = hash2(vec2f(fi, 8.1 + re));
      let sgn = select(1.0, -1.0, h2 < 0.5);
      let pc = cAB * (0.04 + 0.92 * h1) + ln * sgn * (0.006 + (0.02 + 0.2 * fract(h2 * 7.0) * fract(h2 * 7.0)) * ky) + ld * (hash2(vec2f(fi, 12.7)) - 0.5) * 0.05 * ky;
      let tilt = (hash2(vec2f(fi, 5.5)) - 0.5) * 1.1 + sgn * 0.3 * ky + (hash2(vec2f(fi, fs)) - 0.5) * 0.25;
      let dr = ld * cos(tilt) + ln * sin(tilt);
      let q = cP - pc;
      let x = dot(q, dr);
      let y = dot(q, vec2f(-dr.y, dr.x));
      let len = 0.02 + 0.075 * hash2(vec2f(fi, 6.6));
      let wid = 0.002 + 0.0042 * hash2(vec2f(fi, 7.7));
      if (gmod(fi, 5.0) > 3.5) { sliver = max(sliver, max(step(abs(x) / (len * 0.55) + abs(y) / (wid * 0.7), 1.0), step(abs(y) / (len * 0.55) + abs(x) / (wid * 0.7), 1.0))); }
      else { sliver = max(sliver, step(abs(x) / len + abs(y) / wid, 1.0)); }
    }
    // (a burst of rays from the middle of the cut, long along it and short across, every ray new each beat)
    let bq = cP - cAB * 0.5;
    let br = length(bq);
    let ba = atan2(dot(bq, ln), dot(bq, ld));
    let bt = ba / 6.2832 * 120.0 + hash2(vec2f(ff, 7.0));
    let rid = floor(bt);
    let rh = hash2(vec2f(rid, ff + 9.0));
    let rr = (0.04 + 0.62 * rh * rh) * (0.22 + 0.78 * abs(cos(ba))) * (0.75 + 0.45 * ky);
    var burst = step(0.004, br) * step(br, rr) * step(0.3, rh) * step(abs(fract(bt) - 0.5) * 2.0, (0.25 + 0.6 * hash2(vec2f(rid, 3.0))) * (1.0 - br / rr));
    burst = max(burst, exp(-br / 0.016));
    if (beat < 1.5) {
      let tone = smoothstep(0.2, 0.26, lum) + smoothstep(0.55, 0.62, lum);
      if (tone < 1.0) { o = mix(INDIGO, VIOLET, tone); } else { o = mix(VIOLET, GOLD, tone - 1.0); }
      o = mix(o, INDIGO * 0.7, lines * 0.45);
      // light from the line: a sheet of it to both sides, in rays, wider at the second beat
      let ray = 0.75 + 0.25 * step(0.5, hash2(vec2f(floor(hh * 70.0), 2.0 + fs)));
      o = mix(o, LIGHT, exp(-abs(side) / ((0.012 + 0.07 * ky) * ray)) * win * 0.9);
      o = mix(o, vec3f(1.0), core);
    } else if (beat < 2.5) {
      // A blink of light, and the world is still there in it: what is dark in the view stays, as flat shapes of
      // indigo; what is half dark, as indigo hatched across; and the edges of things as thin lines. The blink after
      // the dark keeps less, and has the burst in it, dark on light.
      let after = step(0.6, ky);
      let d0 = select(0.31, 0.23, after > 0.5);
      let d1 = select(0.47, 0.36, after > 0.5);
      let fha = 0.9 + 1.4 * hash2(vec2f(ff, 6.0));
      let fhatch = step(0.5, fract((in.pos.x * cos(fha) + in.pos.y * sin(fha)) * (1080.0 / res.y) / 6.0));
      let shade = 1.0 - smoothstep(d0, d0 + 0.03, lum);
      let halfTone = (1.0 - smoothstep(d1, d1 + 0.03, lum)) * fhatch;
      o = mix(LIGHT, INDIGO, max(shade, halfTone * 0.85));
      o = mix(o, mix(INDIGO, VIOLET, 0.35), lines * select(0.6, 0.35, after > 0.5) * (1.0 - shade));
      o = mix(o, INDIGO, max(max(sliver, core), after * burst * 0.9));
    } else if (beat < 3.5) {
      // The dark, and no two beats of it alike. One beat the world is its edges, drawn in gold; the next it is what
      // was bright in it, as shards of gold hatched across, the hatching laid a new way; and so on by turns, the
      // dark itself deeper or paler.
      let odd = gmod(ff, 2.0);
      let edges = smoothstep(0.15, 0.4, sobel);
      o = mix(vec3f(0.02, 0.014, 0.05), VIOLET * (0.48 + 0.26 * hash2(vec2f(ff, 4.0))), smoothstep(0.1, 0.8, lum));
      if (odd < 0.5) { o = mix(o, GOLD * 0.9, edges * 0.8); }
      else {
        let th = 0.36 + 0.2 * hash2(vec2f(ff, 5.0));
        let ha = 0.5 + 2.2 * hash2(vec2f(ff, 6.0));
        let hatch = step(0.4, fract((in.pos.x * cos(ha) + in.pos.y * sin(ha)) * (1080.0 / res.y) / 5.5));
        // (in long splinters lying the way of the hatching, here and there: the frame stays dark)
        let hu = vUv * asp0;
        let hv = vec2f(dot(hu, vec2f(cos(ha), sin(ha))), dot(hu, vec2f(-sin(ha), cos(ha))));
        let srow = floor(hv.y * 30.0 + ff * 2.7);
        let along = hv.x * 2.4 + hash2(vec2f(srow, ff)) * 7.0;
        let sx = fract(along);
        // (each splinter thin, and pointed at both ends)
        let strip = step(0.68, hash2(vec2f(floor(along), srow) + ff)) * step(abs(fract(hv.y * 30.0 + ff * 2.7) - 0.5) * 2.0, 4.0 * sx * (1.0 - sx));
        o = mix(o, GOLD * 0.88, smoothstep(th, th + 0.03, lum) * hatch * strip * 0.85);
        o = mix(o, GOLD * 0.9, edges * 0.3);
      }
      o += GOLD * exp(-abs(side) / (0.018 + 0.03 * hash2(vec2f(ff, 8.0)))) * win * 0.35;
      o = mix(o, LIGHT, max(max(max(sliver, core), cGap), burst));
    } else {
      o = mix(LIGHT, mix(o, GOLD, 0.35 * (1.0 - ky)), smoothstep(0.0, 1.0, ky));
      o = mix(o, LIGHT, cGap);
    }
  }
  // The circle round the view, from the instant it is let go: written round in two frames, turning a notch each
  // beat; gold, and indigo over the blinks of light.
  let circle = fx.cutDraw.w;
  if (circle > 0.5) {
    let qc = (vUv - 0.5) * asp0 / 0.47;
    let rn = length(qc);
    if (rn > 0.66 && rn < 1.03) {
      let written = select(1.0, fx.cutFx.z, circle < 1.5);
      let aa = fract(atan2(qc.x, qc.y) / 6.2832);
      let I = sgBand(qc, rn, floor(frame) * 0.26, (1.0 / res.y) / 0.47, 0.013) * step(aa, written);
      o = mix(o, select(mix(GOLD, LIGHT, 0.4), INDIGO, circle > 2.5), min(I, 1.0));
    }
  }
  return vec4f(clamp(o * u.tint.rgb + vec3f(dither8Bit(in.pos.xy)) + rainStreak(in.uv), vec3f(0.0), vec3f(1.0)), 1.0);
}

// Lightweight premultiplied display-space FX overlay for transient flashes/tints/shocks over active Look Themes (#1491).
@fragment fn lastFxOverlay(in: Out) -> @location(0) vec4f {
  let vUv = lensUv(vec2f(in.uv.x, 1.0 - in.uv.y));
  let asp0 = vec2f(fx.camR.w, 1.0);
  var col = vec3f(0.0);
  var alpha = 0.0;
  if (fx.doom.x > 0.0) {
    let dist = length((vUv - 0.5) * 1.45);
    let a = clamp(fx.doom.x * (0.28 + 0.52 * dist * dist), 0.0, 0.85);
    col = fx.doomCol.rgb * a;
    alpha = a;
  }
  if (fx.ink.z > 0.0) {
    let a = clamp(fx.ink.z * 0.42, 0.0, 0.85);
    let c = vec3f(1.0, 0.33, 0.08);
    col = col * (1.0 - a) + c * a;
    alpha = alpha * (1.0 - a) + a;
  }
  if (fx.shock.w > 0.0) {
    let sd = (vUv - fx.shock.xy) * asp0;
    let sl = length(sd);
    let so = (sl - fx.shock.z) / (0.02 + fx.shock.z * 0.08);
    let ring = exp(-so * so) * fx.shock.w;
    let a = clamp(ring * 0.35, 0.0, 0.65);
    let c = vec3f(1.0, 0.94, 0.86);
    col = col * (1.0 - a) + c * a;
    alpha = alpha * (1.0 - a) + a;
  }
  if (fx.cutStep.y > 0.0) {
    let a = clamp(fx.cutStep.y * 0.35, 0.0, 0.75);
    let c = vec3f(0.95, 0.96, 1.0);
    col = col * (1.0 - a) + c * a;
    alpha = alpha * (1.0 - a) + a;
  }
  if (fx.ink.y > 0.0) {
    let a = clamp(fx.ink.y, 0.0, 1.0);
    let c = vec3f(1.0, 0.97, 0.9);
    col = col * (1.0 - a) + c * a;
    alpha = alpha * (1.0 - a) + a;
  }
  return vec4f(col, clamp(alpha, 0.0, 1.0));
}
`

const UNIFORM_BYTES = 96
const EXPOSURE_OFFSET = 60

/** Minimal Linear HDR source accepted by `glow`: satisfied by both `Offscreen` and TAA's native-res resolved output. */
export type GlowSource = Pick<Offscreen, 'texture' | 'color' | 'size'> & {
  readonly allocSize?: readonly [number, number]
  /** Active render resolution that sizes the bloom pyramid (#704); defaults to `size`. */
  readonly bloomSize?: readonly [number, number]
  /** Grow-only backing bound for the bloom pyramid (#704); defaults to `allocSize ?? size`. */
  readonly bloomAllocSize?: readonly [number, number]
}

type V3 = [number, number, number]

/**
 * What the spells do to the whole picture this frame (#226). Whoever casts fills its own part each frame (cleave.ts
 * `postFx`, rewind.ts `postFx`, a blast its own) and leaves the rest. Everything is nothing until set: `postFx()`
 * gives one with no effect on, and with none on the plain pass draws. Places are the world's finest cells.
 */
export interface PostFx {
  /** The camera the picture was drawn with, and its width over its height (0: the picture's own). What lies in the world (rings, dome, seam, shock, hole) needs it; with none, those are left out. */
  view: View | null
  aspect: number
  /** The depth's active part as a share of its texture ([1, 1] unless it was drawn into the corner of a bigger one). */
  depthUv: [number, number]
  // ── The Cleave ──
  /** Aimed and being drawn, 0 to 1: the view opens as through a wide lens, dark and soft at its edges, its colours parting there. */
  focus: number
  /** Which beat of the instant: 0 none; 1 the day in indigo, violet and gold with its edges and light from the line; 2 a blink of light, the dark in ink and hatching; 3 the dark, parted, with slivers and a burst; 4 the day coming back through gold. */
  mode: number
  /** How far into that beat (what it means is the beat's own: cleave.ts). */
  beat: number
  /** The instant's frame, of 30 a second: what changes each beat is new each frame. */
  frame: number
  /** The circle round the view: 0 none, 1 being written (`written` 0 to 1 of the way round), 2 whole and gold, 3 whole and indigo. */
  circle: number
  written: number
  /** How far the picture is parted along the line (what is above the cut lifted off it), 0 to 1 and beyond. */
  split: number
  /** The colours parting toward the edge of the view. */
  fringe: number
  /** Which side of the line on the picture is above the cut: 1 or -1. */
  up: number
  /** The cut's line on the picture: its two ends, 0 to 1 with y up (ax, ay, bx, by). */
  line: [number, number, number, number]
  /** The rings that go out in the cut's own sheet: how long since (s; 0 none), the middle of the cut, the way the sheet faces, the way from the eye to its middle, and their size (cells: how far off the cut's middle was struck). */
  rings: { age: number; at: V3; normal: V3; mid: V3; size: number }
  /** Whether the ball of glass that swells from the cut's middle with the rings is drawn (1) or left out (0). */
  dome: number
  /** The day pale for a moment after, 0 to 1. */
  haze: number
  /** The seam left where the cut's sheet meets the world, cooling: how hot (0 none), its half breadth (cells), the eye the cut was made from, the sheet, where the stroke began (`e1`) and across it (`e2`), the angle it spans, and its reach (cells). It needs the picture's depth. */
  seam: { glow: number; width: number; eye: V3; normal: V3; e1: V3; e2: V3; theta: number; reach: number }
  // ── A blast, a singularity ──
  /** A frame of ink as a blast lands: 1, then -1 (the same turned about), else 0. Its rays come from the shock's place. */
  ink: number
  /** White-blind, 0 to 1. */
  white: number
  /** A blast's light on everything, 0 to 1 and a little over. */
  blaze: number
  /** A blast's ring in the air: round a place, so far out (cells), so strong (0 none). It bends what is seen through it. */
  shock: { at: V3; radius: number; power: number }
  /** A singularity: at a place, of so great a radius (cells), so strongly there (0 none), and how hard the view is drawn to it. What is nearer the eye than it is left alone (by depth). */
  hole: { at: V3; radius: number; power: number; pull: number }
  // ── Time ──
  /** How far the colour is drained (0 to 1), to `doomTint` times its brightness with `doomKeep` of its own colour kept. Stopped time: a cold silver. */
  doom: number
  /** How much what is warm (fire, embers, red flowers) keeps its colour through that, 0 to 1. */
  doomWarm: number
  doomTint: V3
  doomKeep: number
  /** Time wound back, 0 to 1: the picture drawn out along the way to its middle, its colours parting. */
  rewind: number
  /** How far out from the middle of the view the draining has gone, in heights of the view (9 or more: all of it). */
  wave: number
}

/** A `PostFx` with nothing on. */
export function postFx(): PostFx {
  return {
    view: null, aspect: 0, depthUv: [1, 1],
    focus: 0, mode: 0, beat: 0, frame: 0, circle: 0, written: 0, split: 0, fringe: 0, up: 1, line: [0, 0, 0, 0],
    rings: { age: 0, at: [0, 0, 0], normal: [0, 1, 0], mid: [0, 0, 1], size: 200 }, dome: 1, haze: 0,
    seam: { glow: 0, width: 0.7, eye: [0, 0, 0], normal: [0, 1, 0], e1: [1, 0, 0], e2: [0, 0, 1], theta: 0, reach: 0 },
    ink: 0, white: 0, blaze: 0, shock: { at: [0, 0, 0], radius: 0, power: 0 }, hole: { at: [0, 0, 0], radius: 0, power: 0, pull: 0 },
    doom: 0, doomWarm: 0, doomTint: [0.5, 0.06, 0.05], doomKeep: 0.05, rewind: 0, wave: 9,
  }
}
/** Whether anything in it would change the picture: with nothing on, the plain pass draws. */
export function fxLive(fx: PostFx): boolean {
  return fx.focus > 0 || fx.mode > 0 || fx.circle > 0 || fx.split > 0 || fx.fringe > 0 || fx.rings.age > 0 || fx.haze > 0 || fx.seam.glow > 0.001
    || fx.ink !== 0 || fx.white > 0 || fx.blaze > 0 || fx.shock.power > 0 || fx.hole.power > 0 || fx.doom > 0 || fx.rewind > 0 || fx.wave < 8
}
/**
 * Whether `fx` requires the full linear-HDR spell compositor (`lastFx`) rather than a display-space overlay on top of an
 * active Look Theme: full-screen Cleave beats/rings/seams, Rewind time-warp/wave, singularities, or ink inversion frames.
 * Transient hit flashes (`doom`), blast glow (`blaze`), `white`, `haze`, and `shock` rings composite over active Look Themes
 * so brief combat hits do not drop stylised looks (#1491).
 */
export function fxNeedsFullPass(fx: PostFx): boolean {
  return fx.focus > 0 || fx.fringe > 0 || fx.mode > 0 || fx.circle > 0 || fx.split > 0 || fx.rings.age > 0 || fx.seam.glow > 0.001
    || fx.ink !== 0 || fx.hole.power > 0 || fx.rewind > 0 || fx.wave < 8
}

/** Minimum wall-clock seconds between full-screen ink inversions from any source (blast or rewind), keeping flashes under WCAG 2.3.1 (<= 2/s < 3/s). */
export const BLAST_INK_COOLDOWN = 0.5
/**
 * Maximum distance (cells = 10 cm) at which a blast may trigger a full-screen ink inversion: 1,200 cells (120 m,
 * roughly one San Francisco city block). Beyond that even a large blast subtends only a few degrees of the view,
 * so inverting the whole picture is disproportionate and lets distant or remote blasts flash the player's screen.
 */
export const BLAST_INK_MAX_DIST = 1200

/** Whether a blast at `at` (finest cells) with `radius` is close enough and inside the camera's view to earn a full-screen ink flash. */
export function blastCanInk(at: readonly number[], radius: number, view: View, aspect: number): boolean {
  const rx = at[0] - view.eye[0], ry = at[1] - view.eye[1], rz = at[2] - view.eye[2]
  const dist = Math.hypot(rx, ry, rz)
  if (dist > BLAST_INK_MAX_DIST) return false
  if (dist <= radius * 2) return true
  const along = rx * view.forward[0] + ry * view.forward[1] + rz * view.forward[2]
  if (along <= 0) return false
  const halfY = along * view.tanHalf
  const halfX = halfY * Math.max(aspect, 0.1)
  const x = rx * view.right[0] + ry * view.right[1] + rz * view.right[2]
  const y = rx * view.up[0] + ry * view.up[1] + rz * view.up[2]
  return Math.abs(x) <= halfX + radius && Math.abs(y) <= halfY + radius
}

export interface BlastFlashState {
  at: V3
  radius: number
  t: number
  ink: boolean
}

/**
 * Shared wall-clock rate limiter for full-screen `PostFx.ink` inversions across all sources (blasts and rewind),
 * honouring `prefers-reduced-motion` and preserving rewind's ink when a blast's own ink beat is zero.
 */
export function createInkGate() {
  let lastInkAt = -Infinity
  let rewindInk: 'idle' | 'allowed' | 'blocked' = 'idle'
  const allow = (nowSec: number, reducedMotion: boolean): boolean => {
    if (reducedMotion || nowSec - lastInkAt < BLAST_INK_COOLDOWN) return false
    lastInkAt = nowSec
    return true
  }
  return {
    allow,
    /** Applies the shared cooldown and reduced-motion gate to `rewind.postFx`'s `ink` before blasts run. */
    gateRewind(fx: PostFx, nowSec: number, reducedMotion: boolean): void {
      if (fx.ink === 0) { rewindInk = 'idle'; return }
      if (rewindInk === 'idle') rewindInk = allow(nowSec, reducedMotion) ? 'allowed' : 'blocked'
      if (rewindInk !== 'allowed' || reducedMotion) fx.ink = 0
    },
    /** Applies a blast's air shock ring onto `fx` (no full-screen ink/blaze flash). */
    applyBlast(fx: PostFx, blast: BlastFlashState, _reducedMotion: boolean): void {
      const k = blast.t / 0.7
      fx.shock.at[0] = blast.at[0]; fx.shock.at[1] = blast.at[1]; fx.shock.at[2] = blast.at[2]
      fx.shock.radius = blast.radius * (1.5 + 14 * k)
      fx.shock.power = (1 - k) * Math.min(1, blast.radius / 24)
    },
  }
}

/** The runes (32: eight across, four down), each as strokes on a grid 4 wide and 6 tall with y up: lines of points, parted by '|'. Staves and slants, as cut with a knife. */
const RUNES = [
  '1,0 1,6|1,2.5 3.5,4.5|1,4 3,6', '0.5,0 0.5,6 3.5,4 3.5,0', '1,0 1,6|1,4.5 3,3 1,1.5', '1,0 1,6|1,6 3.5,4.5|1,4 3.5,2.5', '1,0 1,6 3.2,4.6 1,3.2 3.4,0', '3.2,5 1,3 3.2,1', '0.5,0.5 3.5,5.5|0.5,5.5 3.5,0.5', '1,0 1,6 3.2,4.5 1,3',
  '0.7,0 0.7,6|3.3,0 3.3,6|0.7,4 3.3,2', '2,0 2,6|0.7,4 3.3,2', '2,0 2,6', '2.4,6 0.9,4.4 2.4,2.8|1.6,3.2 3.1,1.6 1.6,0', '2,0 2,6|2,6 3.4,4.6|2,0 0.6,1.4', '1,0 1,6 2.2,4.8 3.4,6|1,0 2.2,1.2 3.4,0', '2,0 2,6|2,3.2 0.5,5.6|2,3.2 3.5,5.6', '3.2,6 1,4.2 3,2.4 0.8,0',
  '2,0 2,6|0.5,4.2 2,6 3.5,4.2', '1,0 1,6 3.2,4.6 1,3 3.2,1.4 1,0', '0.7,0 0.7,6 2,4.2 3.3,6 3.3,0', '0.7,0 0.7,6 3.3,3.4|3.3,0 3.3,6 0.7,3.4', '1.2,0 1.2,6 3.2,4', '2,5.2 3.6,3 2,0.8 0.4,3 2,5.2', '0.6,0.6 0.6,5.4 3.4,0.6 3.4,5.4 0.6,0.6', '0.6,0 3.2,3.6 2,5.6 0.8,3.6 3.4,0',
  '2,0 2,6|0.6,5 3.4,5|0.6,1 3.4,1', '0.7,6 0.7,0 3.3,0|0.7,3 2.6,3', '2,0 2,6|0.6,4.6 2,3.2 3.4,4.6|0.6,0.4 2,1.8 3.4,0.4', '0.6,0 2,6 3.4,0|1.2,2.4 2.8,2.4', '0.6,6 3.4,6 0.6,0 3.4,0 0.6,6', '1,0 1,6|1,5 3.2,3.5|1,3.2 3.2,1.7|1,1.5 2.4,0.5', '2,6 2,2.4|2,2.4 0.6,0.6|2,2.4 3.4,0.6|0.8,4.4 3.2,4.4', '0.6,3 2,6 3.4,3 2,0 0.6,3|2,0 2,6',
] as const
/**
 * The rune atlas every circle is written with, drawn here from the strokes above (no picture is fetched, and no
 * canvas is needed: it is the same in a worker and in a headless browser): one byte a pixel, 8 runes across and 4
 * down, each in a square of `cell` pixels, the first at the top left.
 */
export function runeAtlas(cell = 64): { width: number; height: number; data: Uint8Array<ArrayBuffer> } {
  const width = cell * 8, height = cell * 4, data = new Uint8Array(width * height)
  const wide = 0.05, soft = 0.9 / cell
  RUNES.forEach((rune, g) => {
    const segs: number[] = []
    for (const line of rune.split('|')) {
      const pts = line.split(' ').map((p) => p.split(',').map(Number))
      for (let i = 0; i + 1 < pts.length; i++) segs.push(0.22 + pts[i][0] * 0.14, 0.13 + pts[i][1] * 0.123, 0.22 + pts[i + 1][0] * 0.14, 0.13 + pts[i + 1][1] * 0.123)
    }
    const ox = (g % 8) * cell, oy = Math.floor(g / 8) * cell
    for (let py = 0; py < cell; py++) for (let px = 0; px < cell; px++) {
      const x = (px + 0.5) / cell, y = 1 - (py + 0.5) / cell
      let d = 9
      for (let k = 0; k < segs.length; k += 4) {
        const ax = segs[k], ay = segs[k + 1], bx = segs[k + 2] - ax, by = segs[k + 3] - ay
        const t = Math.min(1, Math.max(0, ((x - ax) * bx + (y - ay) * by) / (bx * bx + by * by || 1)))
        d = Math.min(d, Math.hypot(x - ax - bx * t, y - ay - by * t))
      }
      const a = 1 - Math.min(1, Math.max(0, (d - wide + soft) / (2 * soft)))
      data[(oy + py) * width + ox + px] = Math.round(255 * a * a * (3 - 2 * a))
    }
  })
  return { width, height, data }
}

/** Vec4s in the spells' uniform block (the `Fx` struct). */
const FX_VEC4S = 22
const dot3 = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/** Per-pixel window portal alpha source (the scene offscreen colour buffer's alpha channel) for premultiplied canvas cutout. */
export interface PortalMask {
  readonly view: GPUTextureView
  readonly uvMax: readonly [number, number]
  readonly uvClamp: readonly [number, number]
}

/** The last pass: draws the picture to the screen. */
type GlowDraw = (
  encoder: GPUCommandEncoder,
  from: GlowSource,
  to: GPUTextureView,
  rain?: number,
  time?: number,
  grade?: readonly [number, number],
  night?: number,
  tint?: readonly [number, number, number],
  drive?: number,
  drift?: number,
  /** What the spells do to the picture this frame; left out, or with nothing on, the plain pass draws. */
  fx?: PostFx | null,
  /** The picture's depth (a texture that can be read: gpu.ts `depthFor`), for what must know how far off things are; left out, nothing is hidden and the seam is not drawn. */
  depth?: GPUTextureView | null,
  /** Optional window-portal alpha mask for YouTube skyscraper cutout (`alphaMode: 'premultiplied'`). */
  portal?: PortalMask | null,
  /** Optional surface-locked Look Theme, McGuire velocity-tile motion blur, halo-free DoF/anamorphic bokeh, and albedo-preserving bloom (#601). */
  look?: GlowLookInput | null,
  /** Solar daylight fraction before weather and indoor overrides. */
  skyDay?: number,
  /** Simulated seconds per wall-clock second. */
  gameRate?: number,
  /** Low-sun lighting weight, reaching one at the horizon. */
  lowSun?: number,
  /** Optional effective perceptual RCAS sharpening strength in `[0, 1]` folded into final composite (#1182). */
  rcas?: number,
  /** Precompile on equip. While looking through the lens, pass the active depth extent before temporal upscaling. */
  scope?: 'warm' | readonly [number, number],
  /** Optional third-person combat optics (half-res ADS bokeh, heat shimmer, projected reticle, thermal/breach optic, #1566). */
  combatOptics?: CombatOpticsInput | null,
  /** Active depth extent while looking out from under cover in rain. */
  shelteredSize?: readonly [number, number],
  /** Optional high-speed driving & street-racing optics (anamorphic night/wet flares + boost chromatic fringe, #1567). */
  drivingOptics?: DrivingOpticsInput | null,
  /** Optional hot-asphalt heat mirage optics (lazy pre-bloom HDR pass, 0 ms when idle/wet/night/Low, #1568). */
  atmosphereOptics?: AtmosphereOpticsInput | null,
) => void
/** The last pass, plus async pre-warm hooks for first-5m variants (`warmFirst5m`), spells (`warmFx`) and stylised looks/motion-blur/DoF (`warmLook`). */
export type GlowPass = GlowDraw & {
  warmFirst5m?(opts?: { readonly optics?: boolean; readonly scope?: boolean }): Promise<void>
  warmFx(): Promise<boolean>
  warmLook(): Promise<boolean>
  setExposureScale(scale: number): void
  /** Enable or disable 64-bin compute HDR log-luminance histogram auto-exposure live (#1557). */
  setAutoExposure(enabled: boolean): void
  /** Reset temporal eye-adaptation state on the next draw (e.g. camera cuts or teleports). */
  resetAutoExposure(): void
  /** GPU buffer holding 4 floats `[finalExposure, adaptGain, avgLogLum, targetGain]` (`COPY_SRC`). */
  readonly exposureBuffer: GPUBuffer
  /** Active mipmapped SPD bloom pyramid texture (for GPU regression parity tests). */
  bloomPyramidTexture(): GPUTexture | null
  /** The exposure the last draw mapped the picture with (before the GPU histogram multiplier, which it does not read back). */
  exposure(): number
  /** Stats from the lazy Render Graph combat optics pass (`null` until first active combat optics frame, #1566). */
  combatOpticsStats(): CombatOpticsStats | null
  /** Stats from the lazy Render Graph driving optics pass (`null` until first active driving optics frame, #1567). */
  drivingOpticsStats(): DrivingOpticsStats | null
  /** Stats from the lazy Render Graph atmosphere optics pass (`null` until first active mirage frame, #1568). */
  atmosphereOpticsStats(): AtmosphereOpticsStats | null
  destroy(): void
}

/** Draws Linear HDR `from` to swapchain `to` with shared-memory SPD Karis bloom, 64-bin compute HDR histogram auto-exposure, SDR tone mapping, and optional rain. */
export async function glow(gpu: Gpu, opts?: { readonly autoExposure?: boolean }): Promise<GlowPass> {
  const { device } = gpu
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
    ],
  })
  const portalLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
    ],
  })
  const basePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] })
  const portalPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, portalLayout] })
  const small: GPUTextureFormat = 'rgba16float'
  const variantLabel = (mask: number) => `${(mask & 1) ? ' rcas' : ''}${(mask & 2) ? ' rain' : ''}${(mask & 4) ? ' scope' : ''}`
  const compositeConstants = (mask: number) => ({ RCAS: (mask & 1) ? 1 : 0, RAIN: (mask & 2) ? 1 : 0, SCOPE: (mask & 4) ? 1 : 0 })
  const { glowMod, lastPlain, lastRcas } = await withShader(device, 'glow', codeOf(gpu.canF16), async (module) => {
    const make = (entryPoint: string, format: GPUTextureFormat, constants?: Record<string, number>) =>
      createRenderPipelineAsync(device, {
        label: `glow ${entryPoint}${constants?.RCAS ? ' rcas' : ''}${constants?.RAIN ? ' rain' : ''}`,
        layout: basePipeLayout,
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint, ...(constants ? { constants } : {}), targets: [{ format }] },
      }, { warmPhase: 'boot' })
    const [lastPlain, lastRcas] = await Promise.all([
      make('last', gpu.format, compositeConstants(0)),
      make('last', gpu.format, compositeConstants(1)),
    ])
    return { glowMod: module, lastPlain, lastRcas }
  })
  const COMP_VARIANTS = 8
  const lastPipes: (GPURenderPipeline | null)[] = [lastPlain, lastRcas, null, null, null, null, null, null]
  const lastMaking: boolean[] = Array.from({ length: COMP_VARIANTS }, () => false)
  let destroyed = false
  const lastPipeFor = (mask: number): GPURenderPipeline => {
    const ready = lastPipes[mask]
    if (ready) return ready
    if (!lastMaking[mask]) {
      lastMaking[mask] = true
      void createRenderPipelineAsync(device, {
        label: `glow last${variantLabel(mask)}`,
        layout: basePipeLayout,
        vertex: { module: glowMod, entryPoint: 'vs' },
        fragment: { module: glowMod, entryPoint: 'last', constants: compositeConstants(mask), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }).then((p) => { lastPipes[mask] = p }, (e) => { lastMaking[mask] = false; console.error('glow last variant failed', e) })
    }
    // Start the weather variant independently, even if the first rainy frame
    // is scoped. Dropping the scope bit limits the fallback to one lookup.
    if (mask & 4) return lastPipeFor(mask & 3)
    return lastPipes[mask & 1] ?? lastPlain
  }
  const portalBlock = device.createBuffer({ label: 'glow portal', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const portalBinds = new WeakMap<GPUTextureView, GPUBindGroup>()
  const portalScratch = new Float32Array(4)
  // Portal pipelines compile lazily via createRenderPipelineAsync on first use so boot pays zero extra modules.
  let portalMod: GPUShaderModule | null = null, portalModMaking = false
  const portalPipes: (GPURenderPipeline | null)[] = Array.from({ length: COMP_VARIANTS }, () => null)
  const portalMaking: boolean[] = Array.from({ length: COMP_VARIANTS }, () => false)
  const portalMaskPipes: (GPURenderPipeline | null)[] = [null, null]
  const portalMaskMaking: boolean[] = [false, false]
  const warmPortalMaskVariant = (scoped: 0 | 1) => {
    if (!portalMod || portalMaskPipes[scoped] || portalMaskMaking[scoped]) return
    portalMaskMaking[scoped] = true
    void createRenderPipelineAsync(device, {
      label: `glow applyPortalMask${scoped ? ' scope' : ''}`,
      layout: portalPipeLayout,
      vertex: { module: portalMod, entryPoint: 'vs' },
      fragment: {
        module: portalMod,
        entryPoint: 'applyPortalMask',
        constants: { SCOPE: scoped },
        targets: [{
          format: gpu.format,
          blend: {
            color: { srcFactor: 'zero', dstFactor: 'src-alpha', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' },
          },
        }],
      },
    }, { warmPhase: 'lazy' }).then((p) => { portalMaskPipes[scoped] = p }, (e) => { portalMaskMaking[scoped] = false; console.error('glow applyPortalMask pipeline failed', e) })
  }
  const warmPortalVariant = (mask: number) => {
    if (!portalMod || portalPipes[mask]) return
    // A failed fallback can retry while the scoped pipeline is still pending.
    if (mask & 4) warmPortalVariant(mask & 3)
    if (portalMaking[mask]) return
    portalMaking[mask] = true
    void createRenderPipelineAsync(device, {
      label: `glow lastPortal${variantLabel(mask)}`,
      layout: portalPipeLayout,
      vertex: { module: portalMod, entryPoint: 'vs' },
      fragment: { module: portalMod, entryPoint: 'lastPortal', constants: compositeConstants(mask), targets: [{ format: gpu.format }] },
    }, { warmPhase: 'lazy' }).then((p) => { portalPipes[mask] = p }, (e) => { portalMaking[mask] = false; console.error('glow lastPortal pipeline failed', e) })
  }
  const warmPortal = (mask = 0) => {
    if (portalMod) { warmPortalVariant(mask); warmPortalMaskVariant((mask & 4) ? 1 : 0); return }
    if (portalModMaking) return
    portalModMaking = true
    void shader(device, 'glow portal', PORTAL_CODE)
      .then((mod) => {
        portalMod = mod
        warmPortalVariant(0)
        warmPortalMaskVariant(0)
        if (mask !== 0) warmPortalVariant(mask)
        if (mask & 4) warmPortalMaskVariant(1)
      }, (e) => { portalModMaking = false; console.error('glow portal shader failed', e) })
  }
  const portalPipeFor = (mask: number): GPURenderPipeline | null => {
    const p = portalPipes[mask]
    if (p) return p
    warmPortal(mask)
    return portalPipes[mask & 3] ?? portalPipes[mask & 1] ?? portalPipes[0]
  }
  const portalMaskPipeFor = (mask: number): GPURenderPipeline | null => {
    const scoped: 0 | 1 = (mask & 4) ? 1 : 0
    const p = portalMaskPipes[scoped]
    if (p) return p
    warmPortal(mask)
    return portalMaskPipes[0]
  }
  const sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })

  const blocks = Array.from({ length: 8 }, () => device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }))

  // ── 64-bin compute HDR log-luminance histogram auto-exposure (#1557) ──
  const histBgl = device.createBindGroupLayout({
    label: 'glow-hist-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 64 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const histPl = device.createPipelineLayout({ label: 'glow-hist-pl', bindGroupLayouts: [histBgl] })
  // ── Shared-memory Single-Pass Downsampler (SPD) for the 4-mip bloom pyramid (#1557) ──
  const bloomSpdBgl = device.createBindGroupLayout({
    label: 'glow-bloom-spd-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 64 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: {} },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: small } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: small } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: small } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: small } },
    ],
  })
  const bloomSpdPl = device.createPipelineLayout({ label: 'glow-bloom-spd-pl', bindGroupLayouts: [bloomSpdBgl] })

  const [histMod, bloomSpdMod] = await Promise.all([
    shader(device, 'glow-hist-exposure', HIST_EXPOSURE_WGSL),
    shader(device, 'glow-bloom-spd', BLOOM_SPD_WGSL),
  ])
  const [histBuildPipe, histReducePipe, bloomSpdPipe, bloomSpdMip0Pipe, bloomUpsamplePipe] = await Promise.all([
    createComputePipelineAsync(device, { label: 'glow-hist-build', layout: histPl, compute: { module: histMod, entryPoint: 'cs_hist_build' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(device, { label: 'glow-hist-reduce', layout: histPl, compute: { module: histMod, entryPoint: 'cs_hist_reduce' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(device, { label: 'glow-bloom-spd', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_spd' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(device, { label: 'glow-bloom-spd-mip0', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_spd_mip0' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(device, { label: 'glow-bloom-upsample', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_upsample' } }, { warmPhase: 'boot' }),
  ])

  const histUbo = device.createBuffer({ label: 'glow-hist-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const histBins = device.createBuffer({ label: 'glow-hist-bins', size: 64 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  const eye = device.createBuffer({ label: 'glow-eye-exposure', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  device.queue.writeBuffer(eye, 0, new Float32Array([DAY_EXPOSURE, 1.0, -1.5, 1.0]))
  const histGroups = new WeakMap<GPUTextureView, GPUBindGroup>()
  const histRaw = new ArrayBuffer(64)
  const histU32 = new Uint32Array(histRaw)
  const histF32 = new Float32Array(histRaw)
  let autoExposureOn = opts?.autoExposure ?? ADAPT
  let resetEyeNext = false
  let lastEyeTime = -1

  const bloomSpdUbo = device.createBuffer({ label: 'glow-bloom-spd-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  const bloomSpdRaw = new ArrayBuffer(64)
  const bloomSpdF32 = new Float32Array(bloomSpdRaw)
  const bloomSpdU32 = new Uint32Array(bloomSpdRaw)
  const BLOOM_SPD_EXPOSURE_OFFSET = 28

  // 4 disjoint 1x1 write-only scratch textures keep unused SPD storage bindings strictly non-aliasing.
  const spdScratchTexs = Array.from({ length: 4 }, (_, i) => device.createTexture({
    label: `glow-spd-scratch-${i}`,
    size: [1, 1],
    format: small,
    usage: GPUTextureUsage.STORAGE_BINDING,
  }))
  const spdScratchViews = spdScratchTexs.map((t) => t.createView())
  const scratch = new Float32Array(24)
  const qActiveScratch: [number, number] = [1, 1]
  const motionWorkSizeScratch: [number, number] = [1, 1]
  const motionWorkAllocScratch: [number, number] = [1, 1]
  const dofWorkSizeScratch: [number, number] = [1, 1]
  const dofWorkAllocScratch: [number, number] = [1, 1]
  const motionWorkSrc: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number] } = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: motionWorkSizeScratch,
    allocSize: motionWorkAllocScratch,
  }
  const dofWorkSrc: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number] } = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: dofWorkSizeScratch,
    allocSize: dofWorkAllocScratch,
  }
  const writeU = (
    idx: number,
    stepX: number, stepY: number, strength: number, pad: number,
    tr: number, tg: number, tb: number, ta: number,
    uvMaxX: number, uvMaxY: number, uvClampX: number, uvClampY: number,
    spreadMaxX = 1, spreadMaxY = 1, exposure = DAY_EXPOSURE,
    rcasSharp = 0, rainAspect = 1, rainT = 0, rainStr = 0,
    sW = 1, sH = 1, sStepX = 0, sStepY = 0, sheltered = false,
  ) => {
    scratch[0] = stepX; scratch[1] = stepY; scratch[2] = strength; scratch[3] = pad
    scratch[4] = tr; scratch[5] = tg; scratch[6] = tb; scratch[7] = ta
    scratch[8] = uvMaxX; scratch[9] = uvMaxY; scratch[10] = uvClampX; scratch[11] = uvClampY
    scratch[12] = spreadMaxX; scratch[13] = spreadMaxY; scratch[14] = rcasSharp; scratch[15] = exposure
    scratch[16] = rainAspect; scratch[17] = rainT; scratch[18] = rainStr; scratch[19] = sheltered ? 1 : 0
    scratch[20] = sW; scratch[21] = sH; scratch[22] = sStepX; scratch[23] = sStepY
    device.queue.writeBuffer(blocks[idx], 0, scratch)
  }

  // Persistent grow-only mipmapped SPD bloom pyramid: caches per-source bind groups in a WeakMap so switching
  // between `Offscreen` and TAA's native-res output (or dynamic resolution `steer`) causes zero churn.
  interface Kept {
    alloc: readonly [number, number]
    quarter: readonly [number, number]
    mipCount: number
    pyrTex: GPUTexture
    pyrAllView: GPUTextureView
    pyrMipViews: GPUTextureView[]
    spreadTex: GPUTexture
    spreadView: GPUTextureView
    spdMip0Bg: GPUBindGroup
    spdUpsampleBg: GPUBindGroup
    spdBaseByView: WeakMap<GPUTextureView, GPUBindGroup>
    bindsByTex: WeakMap<GPUTexture, GPUBindGroup[]>
  }
  let kept: Kept | null = null
  const emptyDepth = device.createTexture({ label: 'no depth', size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING })
  const noDepth = emptyDepth.createView()
  const scopeBinds = new WeakMap<GPUBindGroup, WeakMap<GPUTextureView, GPUBindGroup>>()
  const bind = (picture: GPUTextureView, spread: GPUTextureView, uniforms: GPUBuffer, depth = noDepth) =>
    device.createBindGroup({ layout, entries: [{ binding: 0, resource: picture }, { binding: 1, resource: sampler }, { binding: 2, resource: spread }, { binding: 3, resource: { buffer: uniforms } }, { binding: 4, resource: depth }] })

  const keep = (from: GlowSource): { k: Kept; binds: GPUBindGroup[]; spdBaseBg: GPUBindGroup } => {
    const srcAlloc = from.allocSize ?? from.size
    const bAlloc = from.bloomAllocSize ?? srcAlloc
    const bSize = from.bloomSize ?? from.size
    const alloc: readonly [number, number] = [
      Math.min(srcAlloc[0], Math.max(bAlloc[0], bSize[0])),
      Math.min(srcAlloc[1], Math.max(bAlloc[1], bSize[1])),
    ]
    const needGrow = !kept || alloc[0] > kept.alloc[0] || alloc[1] > kept.alloc[1]
    if (needGrow) {
      const nextAlloc: readonly [number, number] = kept
        ? [Math.max(alloc[0], kept.alloc[0]), Math.max(alloc[1], kept.alloc[1])]
        : [alloc[0], alloc[1]]
      const quarter: readonly [number, number] = [Math.max(1, Math.ceil(nextAlloc[0] / 4)), Math.max(1, Math.ceil(nextAlloc[1] / 4))]
      const mipCount = Math.min(4, Math.floor(Math.log2(Math.max(quarter[0], quarter[1]))) + 1)
      kept?.pyrTex.destroy()
      kept?.spreadTex.destroy()
      const pyrTex = device.createTexture({
        label: `glow-bloom-pyr-${quarter[0]}x${quarter[1]}`,
        size: [quarter[0], quarter[1]],
        mipLevelCount: mipCount,
        format: small,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      const pyrAllView = pyrTex.createView({ baseMipLevel: 0, mipLevelCount: mipCount })
      const pyrMipViews = Array.from({ length: mipCount }, (_, m) => pyrTex.createView({ baseMipLevel: m, mipLevelCount: 1 }))
      const spreadTex = device.createTexture({
        label: `glow-bloom-spread-${quarter[0]}x${quarter[1]}`,
        size: [quarter[0], quarter[1]],
        format: small,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      })
      const spreadView = spreadTex.createView()
      const mipOrScratch = (m: number, slot: number) => m < mipCount ? pyrMipViews[m] : spdScratchViews[slot]
      const spdMip0Bg = device.createBindGroup({
        label: 'glow-bloom-spd-mip0-bg',
        layout: bloomSpdBgl,
        entries: [
          { binding: 0, resource: { buffer: bloomSpdUbo } },
          { binding: 1, resource: pyrMipViews[0] },
          { binding: 2, resource: sampler },
          { binding: 3, resource: spdScratchViews[0] },
          { binding: 4, resource: mipOrScratch(1, 1) },
          { binding: 5, resource: mipOrScratch(2, 2) },
          { binding: 6, resource: mipOrScratch(3, 3) },
        ],
      })
      const spdUpsampleBg = device.createBindGroup({
        label: 'glow-bloom-upsample-bg',
        layout: bloomSpdBgl,
        entries: [
          { binding: 0, resource: { buffer: bloomSpdUbo } },
          { binding: 1, resource: pyrAllView },
          { binding: 2, resource: sampler },
          { binding: 3, resource: spreadView },
          { binding: 4, resource: spdScratchViews[0] },
          { binding: 5, resource: spdScratchViews[1] },
          { binding: 6, resource: spdScratchViews[2] },
        ],
      })
      kept = {
        alloc: nextAlloc, quarter, mipCount, pyrTex, pyrAllView, pyrMipViews, spreadTex, spreadView,
        spdMip0Bg, spdUpsampleBg, spdBaseByView: new WeakMap(), bindsByTex: new WeakMap(),
      }
    }
    const k = kept!
    let binds = k.bindsByTex.get(from.texture)
    if (!binds) {
      binds = [
        bind(from.color, k.spreadView, blocks[0]),
        bind(k.spreadView, k.spreadView, blocks[1]),
        bind(k.spreadView, k.spreadView, blocks[2]),
        bind(from.color, k.spreadView, blocks[3]),
      ]
      k.bindsByTex.set(from.texture, binds)
    }
    let spdBaseBg = k.spdBaseByView.get(from.color)
    if (!spdBaseBg) {
      const mipOrScratch = (m: number, slot: number) => m < k.mipCount ? k.pyrMipViews[m] : spdScratchViews[slot]
      spdBaseBg = device.createBindGroup({
        label: 'glow-bloom-spd-base-bg',
        layout: bloomSpdBgl,
        entries: [
          { binding: 0, resource: { buffer: bloomSpdUbo } },
          { binding: 1, resource: from.color },
          { binding: 2, resource: sampler },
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

  // The spells' pass (#226): its own module, pipeline, uniforms, rune atlas and a depth of one pixel for when none is
  // given. Built the first time effects are handed in (or by `warmFx`), off the frame; until it is there, and if it
  // cannot be built on this device, the plain pass draws and nothing else changes.
  interface FxPass {
    module: GPUShaderModule
    pipeLayout: GPUPipelineLayout
    pipes: (GPURenderPipeline | null)[]
    making: boolean[]
    overlayPipes: (GPURenderPipeline | null)[]
    overlayMaking: boolean[]
    layout: GPUBindGroupLayout
    block: GPUBuffer
    runeTex: GPUTexture
    runes: GPUTextureView
    none: GPUTextureView
    binds: WeakMap<GPUTextureView, GPUBindGroup>
  }
  let fxPass: FxPass | null = null, fxBuilding: Promise<boolean> | null = null
  const fxData = new Float32Array(FX_VEC4S * 4)
  const fxOverlayPipeFor = (fp: FxPass, mask: number): GPURenderPipeline => {
    const scoped: 0 | 1 = (mask & 4) ? 1 : 0
    const ready = fp.overlayPipes[scoped]
    if (ready) return ready
    if (!fp.overlayMaking[scoped]) {
      fp.overlayMaking[scoped] = true
      void createRenderPipelineAsync(device, {
        label: `glow lastFxOverlay${scoped ? ' scope' : ''}`,
        layout: fp.pipeLayout,
        vertex: { module: fp.module, entryPoint: 'vs' },
        fragment: {
          module: fp.module,
          entryPoint: 'lastFxOverlay',
          constants: { SCOPE: scoped },
          targets: [{
            format: gpu.format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
      }, { warmPhase: 'first5m' }).then((p) => { fp.overlayPipes[scoped] = p }, (e) => { fp.overlayMaking[scoped] = false; console.error('glow lastFxOverlay variant failed', e) })
    }
    return fp.overlayPipes[0]!
  }
  const fxPipeFor = (fp: FxPass, mask: number): GPURenderPipeline => {
    const ready = fp.pipes[mask]
    if (ready) return ready
    if (!fp.making[mask]) {
      fp.making[mask] = true
      void createRenderPipelineAsync(device, {
        label: `glow lastFx${variantLabel(mask)}`,
        layout: fp.pipeLayout,
        vertex: { module: fp.module, entryPoint: 'vs' },
        fragment: { module: fp.module, entryPoint: 'lastFx', constants: compositeConstants(mask), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }).then((p) => { fp.pipes[mask] = p }, (e) => { fp.making[mask] = false; console.error('glow lastFx variant failed', e) })
    }
    if (mask & 4) return fxPipeFor(fp, mask & 3)
    return fp.pipes[mask & 1] ?? fp.pipes[0]!
  }
  const buildFx = async (): Promise<boolean> => {
    const fxModule = await shader(device, 'glow fx', `${HEAD}${DISPLAY}${FX}`)
    const fxLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
      ],
    })
    const pipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, fxLayout] })
    const [pipeline, pipelineRcas, pipelineRain, pipelineRcasRain, overlayPipe] = await Promise.all([
      createRenderPipelineAsync(device, {
        label: 'glow lastFx', layout: pipeLayout, vertex: { module: fxModule, entryPoint: 'vs' },
        fragment: { module: fxModule, entryPoint: 'lastFx', constants: compositeConstants(0), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }),
      createRenderPipelineAsync(device, {
        label: 'glow lastFx rcas', layout: pipeLayout, vertex: { module: fxModule, entryPoint: 'vs' },
        fragment: { module: fxModule, entryPoint: 'lastFx', constants: compositeConstants(1), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }),
      createRenderPipelineAsync(device, {
        label: 'glow lastFx rain', layout: pipeLayout, vertex: { module: fxModule, entryPoint: 'vs' },
        fragment: { module: fxModule, entryPoint: 'lastFx', constants: compositeConstants(2), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }),
      createRenderPipelineAsync(device, {
        label: 'glow lastFx rcas rain', layout: pipeLayout, vertex: { module: fxModule, entryPoint: 'vs' },
        fragment: { module: fxModule, entryPoint: 'lastFx', constants: compositeConstants(3), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'first5m' }),
      createRenderPipelineAsync(device, {
        label: 'glow lastFxOverlay', layout: pipeLayout, vertex: { module: fxModule, entryPoint: 'vs' },
        fragment: {
          module: fxModule,
          entryPoint: 'lastFxOverlay',
          constants: { SCOPE: 0 },
          targets: [{
            format: gpu.format,
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
            },
          }],
        },
      }, { warmPhase: 'first5m' }),
    ])
    if (destroyed) return false
    const atlas = runeAtlas()
    const runeTex = device.createTexture({ label: 'runes', size: [atlas.width, atlas.height], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: runeTex }, atlas.data, { bytesPerRow: atlas.width }, [atlas.width, atlas.height])
    const block = device.createBuffer({ label: 'glow fx', size: fxData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    fxPass = {
      module: fxModule, pipeLayout,
      pipes: [pipeline, pipelineRcas, pipelineRain, pipelineRcasRain, null, null, null, null],
      making: Array.from({ length: COMP_VARIANTS }, () => false),
      overlayPipes: [overlayPipe, null],
      overlayMaking: [false, false],
      layout: fxLayout, block,
      runeTex, runes: runeTex.createView(), none: noDepth, binds: new WeakMap(),
    }
    return true
  }
  const warmFx = () => (fxBuilding ??= buildFx().catch((e) => { console.warn('glow: the spells’ pass could not be built; the plain pass draws', e); return false }))
  /** Where a place in the world is on the picture (0 to 1, y up) and how far off along the eye's forward (cells; under 1: behind). */
  const seenAt = (view: View, aspect: number, p: readonly number[], out: V3) => {
    const rel = [p[0] - view.eye[0], p[1] - view.eye[1], p[2] - view.eye[2]], z = dot3(rel, view.forward), k = 1 / (Math.max(z, 1e-3) * view.tanHalf)
    out[0] = (dot3(rel, view.right) * k) / aspect * 0.5 + 0.5; out[1] = dot3(rel, view.up) * k * 0.5 + 0.5; out[2] = z
    return out
  }
  const spot: V3 = [0, 0, 0]
  /** The spells' uniforms for this frame (the `Fx` struct, in order). */
  const writeFx = (pass: FxPass, fx: PostFx, srcW: number, srcH: number, hasDepth: boolean) => {
    const d = fxData, v = fx.view, aspect = fx.aspect > 0 ? fx.aspect : srcW / srcH
    const put = (i: number, x: number, y: number, z: number, w: number) => { d[i * 4] = x; d[i * 4 + 1] = y; d[i * 4 + 2] = z; d[i * 4 + 3] = w }
    const rel = (i: number, p: readonly number[], w: number) => put(i, p[0] - (v ? v.eye[0] : 0), p[1] - (v ? v.eye[1] : 0), p[2] - (v ? v.eye[2] : 0), w)
    put(0, srcW, srcH, fx.depthUv[0], fx.depthUv[1])
    if (v) { put(1, v.forward[0], v.forward[1], v.forward[2], v.tanHalf); put(2, v.right[0], v.right[1], v.right[2], aspect); put(3, v.up[0], v.up[1], v.up[2], hasDepth ? 1 : 0) }
    else { put(1, 0, 0, -1, 0.7); put(2, 1, 0, 0, aspect); put(3, 0, 1, 0, 0) }
    put(4, fx.line[0], fx.line[1], fx.line[2], fx.line[3])
    put(5, fx.mode, fx.beat, fx.written, fx.fringe)
    put(6, fx.focus, fx.up < 0 ? -1 : 1, fx.frame, fx.circle)
    put(7, fx.split, fx.haze, fx.rings.size, v ? Math.max(0, fx.rings.age) : 0)
    rel(8, fx.rings.at, fx.dome > 0 ? 1 : 0)
    put(9, fx.rings.normal[0], fx.rings.normal[1], fx.rings.normal[2], 0)
    put(10, fx.rings.mid[0], fx.rings.mid[1], fx.rings.mid[2], 0)
    if (v) { seenAt(v, aspect, fx.rings.at, spot); put(11, spot[0], spot[1], 0, 0) } else put(11, 0.5, 0.5, 0, 0)
    rel(12, fx.seam.eye, v ? fx.seam.glow : 0)
    put(13, fx.seam.normal[0], fx.seam.normal[1], fx.seam.normal[2], Math.max(0.05, fx.seam.width))
    put(14, fx.seam.e1[0], fx.seam.e1[1], fx.seam.e1[2], fx.seam.theta)
    put(15, fx.seam.e2[0], fx.seam.e2[1], fx.seam.e2[2], fx.seam.reach)
    put(16, fx.doom, fx.doomWarm, fx.rewind, fx.wave)
    put(17, fx.doomTint[0], fx.doomTint[1], fx.doomTint[2], fx.doomKeep)
    put(18, fx.ink, fx.white, fx.blaze, 0)
    // A blast's ring and a singularity as the eye sees them: nothing of either when it is behind the eye.
    put(19, 0.5, 0.5, 0, 0); put(20, 0.5, 0.5, 0, 0); put(21, 0, 0, 0, 0)
    if (v && fx.shock.power > 0 && seenAt(v, aspect, fx.shock.at, spot)[2] > 1) {
      const far = Math.hypot(fx.shock.at[0] - v.eye[0], fx.shock.at[1] - v.eye[1], fx.shock.at[2] - v.eye[2])
      put(19, spot[0], spot[1], fx.shock.radius / (2 * v.tanHalf * Math.max(far, 10)), fx.shock.power)
    }
    if (v && fx.hole.power > 0 && seenAt(v, aspect, fx.hole.at, spot)[2] > 1) {
      const k = 1 / (2 * v.tanHalf * Math.max(Math.hypot(fx.hole.at[0] - v.eye[0], fx.hole.at[1] - v.eye[1], fx.hole.at[2] - v.eye[2]), 10))
      put(20, spot[0], spot[1], fx.hole.radius * 1.6 * k, fx.hole.power); put(21, fx.hole.radius * k, spot[2], fx.hole.pull, fx.hole.radius)
    }
    device.queue.writeBuffer(pass.block, 0, d)
  }

  const pass = (encoder: GPUCommandEncoder, pipeline: GPURenderPipeline, bg: GPUBindGroup, to: GPUTextureView, onto = false, viewport?: readonly [number, number]) => {
    const p = encoder.beginRenderPass({ label: 'glow-composite', colorAttachments: [{ view: to, loadOp: onto ? 'load' : 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
    if (viewport) {
      p.setViewport(0, 0, viewport[0], viewport[1], 0, 1)
      p.setScissorRect(0, 0, viewport[0], viewport[1])
    }
    p.setPipeline(pipeline)
    p.setBindGroup(0, bg)
    p.draw(3)
    p.end()
  }

  // ── Surface-locked Look Themes, Albedo-Preserving Bloom, McGuire Motion Blur & Halo-Free DoF (#601) ──
  // Lazily built only when `look` is active or pre-warmed via `warmLook()`: zero extra VRAM or compile cost in plain mode.
  interface LookState {
    lookMod: GPUShaderModule
    lookPipeLayout: GPUPipelineLayout
    lookLayout: GPUBindGroupLayout
    lookPipes: (GPURenderPipeline | null)[]
    lookMaking: boolean[]
    lookUbo: GPUBuffer
    brightAuxLayout: GPUBindGroupLayout
    brightAlbedoPipe: GPURenderPipeline
    brightAuxUbo: GPUBuffer
    motionLayout: GPUBindGroupLayout
    tileMaxPipe: GPUComputePipeline
    neighborMaxPipe: GPUComputePipeline
    motionBlurPipe: GPUComputePipeline
    motionUbo: GPUBuffer
    dofLayout: GPUBindGroupLayout
    dofCocPipe: GPUComputePipeline
    dofGatherPipe: GPUComputePipeline
    dofUbo: GPUBuffer
    dummyVis0Tex: GPUTexture
    dummyVis0: GPUTextureView
    dummyVis1Tex: GPUTexture
    dummyVis1: GPUTextureView
    dummySurfAuxTex: GPUTexture
    dummySurfAux: GPUTextureView
    dummyVelTex: GPUTexture
    dummyVel: GPUTextureView
    dummyDepthTex: GPUTexture
    dummyDepth: GPUTextureView
    dummyColorTex: GPUTexture
    dummyColor: GPUTextureView
    // Grow-only intermediate compute targets (allocated only when motion blur or DoF runs).
    capW: number
    capH: number
    tileW: number
    tileH: number
    tileMaxTex: GPUTexture | null
    tileMaxView: GPUTextureView | null
    neighborMaxTex: GPUTexture | null
    neighborMaxView: GPUTextureView | null
    motionOutTex: GPUTexture | null
    motionOutView: GPUTextureView | null
    dofCocTex: GPUTexture | null
    dofCocView: GPUTextureView | null
    dofOutTex: GPUTexture | null
    dofOutView: GPUTextureView | null
    baBind: GPUBindGroup | null
    baSurfAux: GPUTextureView | null
    baVis1: GPUTextureView | null
    baDepth: GPUTextureView | null
    // Cached motion-blur, DoF, and look-composite bind groups keyed by bound views (#1182).
    mBgTile: GPUBindGroup | null
    mBgNeigh: GPUBindGroup | null
    mBgGather: GPUBindGroup | null
    mVel: GPUTextureView | null
    mDepth: GPUTextureView | null
    mColor: GPUTextureView | null
    mTileOut: GPUTextureView | null
    mNeighOut: GPUTextureView | null
    mOut: GPUTextureView | null
    dBgCoc: GPUBindGroup | null
    dBgGather: GPUBindGroup | null
    dColor: GPUTextureView | null
    dDepth: GPUTextureView | null
    dSurfAux: GPUTextureView | null
    dCocOut: GPUTextureView | null
    dOut: GPUTextureView | null
    lBind: GPUBindGroup | null
    lVis0: GPUTextureView | null
    lVis1: GPUTextureView | null
    lSurfAux: GPUTextureView | null
    lVel: GPUTextureView | null
    lDepth: GPUTextureView | null
  }

  let lookState: LookState | null = null
  let lookWarming: Promise<boolean> | null = null
  const lookScratch = new Float32Array(LOOK_UNIFORM_FLOATS)
  const brightAuxScratch = new Float32Array(4)
  const motionScratch = new Float32Array(MOTION_UNIFORM_FLOATS)
  const dofScratch = new Float32Array(DOF_UNIFORM_FLOATS)

  const lookPipeFor = (ls: LookState, mask: number): GPURenderPipeline => {
    const ready = ls.lookPipes[mask]
    if (ready) return ready
    if (!ls.lookMaking[mask]) {
      ls.lookMaking[mask] = true
      void createRenderPipelineAsync(device, {
        label: `glow lastLook${variantLabel(mask)}`,
        layout: ls.lookPipeLayout,
        vertex: { module: ls.lookMod, entryPoint: 'vs' },
        fragment: { module: ls.lookMod, entryPoint: 'lastLook', constants: compositeConstants(mask), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'boot' }).then((p) => { ls.lookPipes[mask] = p }, (e) => { ls.lookMaking[mask] = false; console.error('glow lastLook variant failed', e) })
    }
    if (mask & 4) return lookPipeFor(ls, mask & 3)
    return ls.lookPipes[mask & 1] ?? ls.lookPipes[0]!
  }

  const makeLookResources = (
    lookMod: GPUShaderModule,
    lookPipeLayout: GPUPipelineLayout,
    lookLayout: GPUBindGroupLayout,
    lookPipe: GPURenderPipeline,
    brightAuxLayout: GPUBindGroupLayout,
    brightAlbedoPipe: GPURenderPipeline,
    motionLayout: GPUBindGroupLayout,
    tileMaxPipe: GPUComputePipeline,
    neighborMaxPipe: GPUComputePipeline,
    motionBlurPipe: GPUComputePipeline,
    dofLayout: GPUBindGroupLayout,
    dofCocPipe: GPUComputePipeline,
    dofGatherPipe: GPUComputePipeline,
  ): LookState => {
    const dummyVis0Tex = device.createTexture({ label: 'glow-look-d-vis0', size: [1, 1], format: 'rgba32uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummyVis0Tex }, new Uint32Array([0, 0, 0, 0]), { bytesPerRow: 16 }, [1, 1])
    const dummyVis1Tex = device.createTexture({ label: 'glow-look-d-vis1', size: [1, 1], format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummyVis1Tex }, new Float32Array([-1, -1, 0, 1]), { bytesPerRow: 16 }, [1, 1])
    const dummySurfAuxTex = device.createTexture({ label: 'glow-look-d-surfaux', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummySurfAuxTex }, new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0]), { bytesPerRow: 8 }, [1, 1])
    const dummyVelTex = device.createTexture({ label: 'glow-look-d-vel', size: [1, 1], format: 'rg16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummyVelTex }, new Uint16Array([0, 0]), { bytesPerRow: 4 }, [1, 1])
    const dummyDepthTex = device.createTexture({ label: 'glow-look-d-depth', size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT })
    const dummyColorTex = device.createTexture({ label: 'glow-look-d-color', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    device.queue.writeTexture({ texture: dummyColorTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
    return {
      lookMod,
      lookPipeLayout,
      lookLayout,
      lookPipes: [lookPipe, null, null, null, null, null, null, null],
      lookMaking: Array.from({ length: COMP_VARIANTS }, () => false),
      lookUbo: device.createBuffer({ label: 'glow-look-u', size: LOOK_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      brightAuxLayout,
      brightAlbedoPipe,
      brightAuxUbo: device.createBuffer({ label: 'glow-bright-aux-u', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      motionLayout,
      tileMaxPipe,
      neighborMaxPipe,
      motionBlurPipe,
      motionUbo: device.createBuffer({ label: 'glow-motion-u', size: MOTION_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      dofLayout,
      dofCocPipe,
      dofGatherPipe,
      dofUbo: device.createBuffer({ label: 'glow-dof-u', size: DOF_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      dummyVis0Tex,
      dummyVis0: dummyVis0Tex.createView(),
      dummyVis1Tex,
      dummyVis1: dummyVis1Tex.createView(),
      dummySurfAuxTex,
      dummySurfAux: dummySurfAuxTex.createView(),
      dummyVelTex,
      dummyVel: dummyVelTex.createView(),
      dummyDepthTex,
      dummyDepth: dummyDepthTex.createView(),
      dummyColorTex,
      dummyColor: dummyColorTex.createView(),
      capW: 0,
      capH: 0,
      tileW: 0,
      tileH: 0,
      tileMaxTex: null,
      tileMaxView: null,
      neighborMaxTex: null,
      neighborMaxView: null,
      motionOutTex: null,
      motionOutView: null,
      dofCocTex: null,
      dofCocView: null,
      dofOutTex: null,
      dofOutView: null,
      baBind: null,
      baSurfAux: null,
      baVis1: null,
      baDepth: null,
      mBgTile: null,
      mBgNeigh: null,
      mBgGather: null,
      mVel: null,
      mDepth: null,
      mColor: null,
      mTileOut: null,
      mNeighOut: null,
      mOut: null,
      dBgCoc: null,
      dBgGather: null,
      dColor: null,
      dDepth: null,
      dSurfAux: null,
      dCocOut: null,
      dOut: null,
      lBind: null,
      lVis0: null,
      lVis1: null,
      lSurfAux: null,
      lVel: null,
      lDepth: null,
    }
  }

  const createLookLayouts = () => {
    const lookLayout = device.createBindGroupLayout({
      label: 'glow-look-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const brightAuxLayout = device.createBindGroupLayout({
      label: 'glow-bright-aux-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    })
    const motionLayout = device.createBindGroupLayout({
      label: 'glow-motion-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    const dofLayout = device.createBindGroupLayout({
      label: 'glow-dof-bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    })
    return { lookLayout, brightAuxLayout, motionLayout, dofLayout }
  }

  const buildLookAsync = async (): Promise<boolean> => {
    if (lookState) return true
    const [lookMod, brightMod, motionMod, dofMod] = await Promise.all([
      shader(device, 'glow look', `${HEAD}${DISPLAY}${LOOK_FRAG_WGSL}`),
      shader(device, 'glow bright-albedo', `${HEAD}${BRIGHT_ALBEDO_WGSL}`),
      shader(device, 'glow motion-blur', MOTION_BLUR_WGSL),
      shader(device, 'glow dof-bokeh', DOF_BOKEH_WGSL),
    ])
    if (lookState) return true
    const { lookLayout, brightAuxLayout, motionLayout, dofLayout } = createLookLayouts()
    const lookPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, lookLayout] })
    const motionPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [motionLayout] })
    const dofPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [dofLayout] })
    const [lookPipe, brightAlbedoPipe, tileMaxPipe, neighborMaxPipe, motionBlurPipe, dofCocPipe, dofGatherPipe] = await Promise.all([
      createRenderPipelineAsync(device, {
        label: 'glow lastLook',
        layout: lookPipeLayout,
        vertex: { module: lookMod, entryPoint: 'vs' },
        fragment: { module: lookMod, entryPoint: 'lastLook', constants: compositeConstants(0), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'idle' }),
      createRenderPipelineAsync(device, {
        label: 'glow brightAlbedo',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout, brightAuxLayout] }),
        vertex: { module: brightMod, entryPoint: 'vs' },
        fragment: { module: brightMod, entryPoint: 'brightAlbedo', targets: [{ format: small }] },
      }, { warmPhase: 'idle' }),
      createComputePipelineAsync(device, { label: 'glow tileMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_tile_max' } }, { warmPhase: 'idle' }),
      createComputePipelineAsync(device, { label: 'glow neighborMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_neighbor_max' } }, { warmPhase: 'idle' }),
      createComputePipelineAsync(device, { label: 'glow motionBlur', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_motion_blur' } }, { warmPhase: 'idle' }),
      createComputePipelineAsync(device, { label: 'glow dofCoc', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_coc' } }, { warmPhase: 'idle' }),
      createComputePipelineAsync(device, { label: 'glow dofGather', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_gather' } }, { warmPhase: 'idle' }),
    ])
    if (!lookState && !destroyed) {
      lookState = makeLookResources(
        lookMod, lookPipeLayout, lookLayout, lookPipe, brightAuxLayout, brightAlbedoPipe,
        motionLayout, tileMaxPipe, neighborMaxPipe, motionBlurPipe,
        dofLayout, dofCocPipe, dofGatherPipe,
      )
    }
    return true
  }

  const ensureLookSync = (): LookState => {
    if (lookState) return lookState
    const lookMod = device.createShaderModule({ label: 'glow look', code: `${HEAD}${DISPLAY}${LOOK_FRAG_WGSL}` })
    const brightMod = device.createShaderModule({ label: 'glow bright-albedo', code: `${HEAD}${BRIGHT_ALBEDO_WGSL}` })
    const motionMod = device.createShaderModule({ label: 'glow motion-blur', code: MOTION_BLUR_WGSL })
    const dofMod = device.createShaderModule({ label: 'glow dof-bokeh', code: DOF_BOKEH_WGSL })
    const { lookLayout, brightAuxLayout, motionLayout, dofLayout } = createLookLayouts()
    const lookPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout, lookLayout] })
    const motionPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [motionLayout] })
    const dofPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [dofLayout] })
    lookState = makeLookResources(
      lookMod,
      lookPipeLayout,
      lookLayout,
      createRenderPipeline(device, {
        label: 'glow lastLook',
        layout: lookPipeLayout,
        vertex: { module: lookMod, entryPoint: 'vs' },
        fragment: { module: lookMod, entryPoint: 'lastLook', constants: compositeConstants(0), targets: [{ format: gpu.format }] },
      }, { warmPhase: 'idle', allowSync: true }),
      brightAuxLayout,
      createRenderPipeline(device, {
        label: 'glow brightAlbedo',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout, brightAuxLayout] }),
        vertex: { module: brightMod, entryPoint: 'vs' },
        fragment: { module: brightMod, entryPoint: 'brightAlbedo', targets: [{ format: small }] },
      }, { warmPhase: 'idle', allowSync: true }),
      motionLayout,
      createComputePipeline(device, { label: 'glow tileMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_tile_max' } }, { warmPhase: 'idle', allowSync: true }),
      createComputePipeline(device, { label: 'glow neighborMax', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_neighbor_max' } }, { warmPhase: 'idle', allowSync: true }),
      createComputePipeline(device, { label: 'glow motionBlur', layout: motionPipeLayout, compute: { module: motionMod, entryPoint: 'cs_motion_blur' } }, { warmPhase: 'idle', allowSync: true }),
      dofLayout,
      createComputePipeline(device, { label: 'glow dofCoc', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_coc' } }, { warmPhase: 'idle', allowSync: true }),
      createComputePipeline(device, { label: 'glow dofGather', layout: dofPipeLayout, compute: { module: dofMod, entryPoint: 'cs_dof_gather' } }, { warmPhase: 'idle', allowSync: true }),
    )
    return lookState
  }

  const warmLook = () => (lookWarming ??= buildLookAsync().catch((e) => {
    console.warn('glow: stylised look passes could not be built', e)
    return false
  }))

  const ensureLookComputeTargets = (ls: LookState, w: number, h: number, needMotion: boolean, needDof: boolean) => {
    const rw = Math.max(1, w)
    const rh = Math.max(1, h)
    const grow = rw > ls.capW || rh > ls.capH
    if (grow) {
      ls.capW = Math.max(ls.capW, rw)
      ls.capH = Math.max(ls.capH, rh)
      ls.tileW = Math.max(1, Math.ceil(ls.capW / MOTION_TILE_K))
      ls.tileH = Math.max(1, Math.ceil(ls.capH / MOTION_TILE_K))
      ls.tileMaxTex?.destroy(); ls.tileMaxTex = null; ls.tileMaxView = null
      ls.neighborMaxTex?.destroy(); ls.neighborMaxTex = null; ls.neighborMaxView = null
      ls.motionOutTex?.destroy(); ls.motionOutTex = null; ls.motionOutView = null
      ls.dofCocTex?.destroy(); ls.dofCocTex = null; ls.dofCocView = null
      ls.dofOutTex?.destroy(); ls.dofOutTex = null; ls.dofOutView = null
    }
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    if (needMotion && !ls.motionOutTex) {
      ls.tileMaxTex = device.createTexture({ label: 'glow-tile-max', size: [ls.tileW, ls.tileH], format: 'rgba16float', usage })
      ls.tileMaxView = ls.tileMaxTex.createView()
      ls.neighborMaxTex = device.createTexture({ label: 'glow-neighbor-max', size: [ls.tileW, ls.tileH], format: 'rgba16float', usage })
      ls.neighborMaxView = ls.neighborMaxTex.createView()
      ls.motionOutTex = device.createTexture({ label: 'glow-motion-out', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
      ls.motionOutView = ls.motionOutTex.createView()
    }
    if (needDof && !ls.dofOutTex) {
      ls.dofCocTex = device.createTexture({ label: 'glow-dof-coc', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
      ls.dofCocView = ls.dofCocTex.createView()
      ls.dofOutTex = device.createTexture({ label: 'glow-dof-out', size: [ls.capW, ls.capH], format: 'rgba16float', usage })
      ls.dofOutView = ls.dofOutTex.createView()
    }
  }

  let exposureScale = 1.0
  let lastExposure = DAY_EXPOSURE
  let combatOpticsPass: CombatOpticsPass | null = null
  let drivingOpticsPass: DrivingOpticsPass | null = null
  let atmosphereOpticsPass: AtmosphereOpticsPass | null = null
  const setExposureScale = (scale: number) => {
    exposureScale = Number.isFinite(scale) ? Math.max(0.05, Math.min(8.0, scale)) : 1.0
  }

  const draw: GlowDraw = (
    encoder, from, to, rain = 0, time = 0, grade = [1.25, 0.35], night = 0, tint = [1, 1, 1],
    drive = 0, drift = 0, fx = null, depth = null, portal = null, look = null, skyDay = 1 - night, gameRate = 1, lowSun = 0, rcas = 0, scope, combatOptics = null, shelteredSize, drivingOptics = null, atmosphereOptics = null,
  ) => {
    const scopeSize = scope === 'warm' ? undefined : scope
    const depthSize = scopeSize ?? shelteredSize
    const wantMotion = isMotionBlurActive(look)
    const wantDof = isDofActive(look)
    const wantLookComposite = isLookCompositeActive(look)
    const wantAlbedoBloom = Boolean(look?.buffers?.surfaceAux && look.albedoPreserveBloom !== false)
    const anyLookPass = wantMotion || wantDof || wantLookComposite || wantAlbedoBloom

    const ls = anyLookPass ? ensureLookSync() : null
    const buffers = look?.buffers ?? null
    const effDepth = buffers?.depth ?? depth ?? null
    const srcW = from.size[0], srcH = from.size[1]
    const auxW = buffers?.renderSize ? buffers.renderSize[0] : srcW
    const auxH = buffers?.renderSize ? buffers.renderSize[1] : srcH

    // Optional pre-bloom linear HDR stages: Stage A (McGuire 2-stage velocity-tile motion blur) -> Stage B (Halo-free DoF + anamorphic bokeh).
    let workSrc: GlowSource = from
    if (ls && (wantMotion || wantDof)) {
      const lookAlloc = from.allocSize ?? from.size
      ensureLookComputeTargets(ls, Math.max(srcW, lookAlloc[0]), Math.max(srcH, lookAlloc[1]), wantMotion, wantDof)
      const groupsX = (srcW + 7) >> 3
      const groupsY = (srcH + 7) >> 3

      if (wantMotion && buffers?.velocity && effDepth && ls.tileMaxView && ls.neighborMaxView && ls.motionOutTex && ls.motionOutView) {
        const activeTileW = Math.max(1, Math.ceil(srcW / MOTION_TILE_K))
        const activeTileH = Math.max(1, Math.ceil(srcH / MOTION_TILE_K))
        const mStrength = Math.max(0, Math.min(1, look?.motionBlur ?? 0))
        const mMaxPx = Math.max(4, Math.min(48, look?.motionBlurMaxPx ?? 24))
        const workAlloc = workSrc.allocSize ?? workSrc.size
        packMotionUniforms(
          motionScratch,
          srcW, srcH, auxW, auxH,
          activeTileW, activeTileH, mStrength, mMaxPx,
          srcW / workAlloc[0], srcH / workAlloc[1], time,
          look?.view, look?.aspect ?? (srcW / Math.max(1, srcH)), look?.heroMask,
        )
        device.queue.writeBuffer(ls.motionUbo, 0, motionScratch)

        if (
          !ls.mBgTile || !ls.mBgNeigh || !ls.mBgGather
          || ls.mVel !== buffers.velocity || ls.mDepth !== effDepth || ls.mColor !== workSrc.color
          || ls.mTileOut !== ls.tileMaxView || ls.mNeighOut !== ls.neighborMaxView || ls.mOut !== ls.motionOutView
        ) {
          ls.mVel = buffers.velocity
          ls.mDepth = effDepth
          ls.mColor = workSrc.color
          ls.mTileOut = ls.tileMaxView
          ls.mNeighOut = ls.neighborMaxView
          ls.mOut = ls.motionOutView
          ls.mBgTile = device.createBindGroup({
            layout: ls.motionLayout,
            entries: [
              { binding: 0, resource: { buffer: ls.motionUbo } },
              { binding: 1, resource: buffers.velocity },
              { binding: 2, resource: effDepth },
              { binding: 3, resource: ls.dummyColor },
              { binding: 4, resource: ls.dummyColor },
              { binding: 5, resource: workSrc.color },
              { binding: 6, resource: ls.tileMaxView },
            ],
          })
          ls.mBgNeigh = device.createBindGroup({
            layout: ls.motionLayout,
            entries: [
              { binding: 0, resource: { buffer: ls.motionUbo } },
              { binding: 1, resource: buffers.velocity },
              { binding: 2, resource: effDepth },
              { binding: 3, resource: ls.tileMaxView },
              { binding: 4, resource: ls.dummyColor },
              { binding: 5, resource: workSrc.color },
              { binding: 6, resource: ls.neighborMaxView },
            ],
          })
          ls.mBgGather = device.createBindGroup({
            layout: ls.motionLayout,
            entries: [
              { binding: 0, resource: { buffer: ls.motionUbo } },
              { binding: 1, resource: buffers.velocity },
              { binding: 2, resource: effDepth },
              { binding: 3, resource: ls.tileMaxView },
              { binding: 4, resource: ls.neighborMaxView },
              { binding: 5, resource: workSrc.color },
              { binding: 6, resource: ls.motionOutView },
            ],
          })
        }

        // Stage 1: TileMax (16x16 workgroup reduction)
        const p1 = encoder.beginComputePass({ label: 'glow-motion-tilemax' })
        p1.setPipeline(ls.tileMaxPipe)
        p1.setBindGroup(0, ls.mBgTile)
        p1.dispatchWorkgroups(activeTileW, activeTileH)
        p1.end()

        // Stage 2: NeighborMax (3x3 tile dilation)
        const p2 = encoder.beginComputePass({ label: 'glow-motion-neighbormax' })
        p2.setPipeline(ls.neighborMaxPipe)
        p2.setBindGroup(0, ls.mBgNeigh)
        p2.dispatchWorkgroups((activeTileW + 7) >> 3, (activeTileH + 7) >> 3)
        p2.end()

        // Stage 3: Soft depth-aware directional gather
        const p3 = encoder.beginComputePass({ label: 'glow-motion-blur' })
        p3.setPipeline(ls.motionBlurPipe)
        p3.setBindGroup(0, ls.mBgGather)
        p3.dispatchWorkgroups(groupsX, groupsY)
        p3.end()

        motionWorkSrc.texture = ls.motionOutTex
        motionWorkSrc.color = ls.motionOutView
        motionWorkSizeScratch[0] = srcW; motionWorkSizeScratch[1] = srcH
        motionWorkAllocScratch[0] = ls.capW; motionWorkAllocScratch[1] = ls.capH
        workSrc = motionWorkSrc
      }

      if (wantDof && look?.dof && effDepth && ls.dofCocView && ls.dofOutTex && ls.dofOutView) {
        const d = look.dof
        const focusDepth = Math.max(1, d.focusDepth)
        const aperture = Math.max(0, Math.min(24, d.aperture))
        const focusRange = Math.max(0, d.focusRange ?? focusDepth * 0.08)
        const aniso = Math.max(1, Math.min(3, d.anamorphicRatio ?? 1.0))
        const bokehBoost = Math.max(0, Math.min(6, d.bokehBoost ?? 1.6))
        const hasSurfAux = Boolean(buffers?.surfaceAux)

        dofScratch[0] = srcW; dofScratch[1] = srcH; dofScratch[2] = auxW; dofScratch[3] = auxH
        dofScratch[4] = focusDepth; dofScratch[5] = aperture; dofScratch[6] = focusRange; dofScratch[7] = Math.max(4, Math.min(24, aperture * 1.35))
        dofScratch[8] = aniso; dofScratch[9] = bokehBoost; dofScratch[10] = hasSurfAux ? 1 : 0; dofScratch[11] = 0
        dofScratch[12] = 0; dofScratch[13] = 0; dofScratch[14] = 0; dofScratch[15] = 0
        dofScratch[16] = 0; dofScratch[17] = 0; dofScratch[18] = 0; dofScratch[19] = 0
        device.queue.writeBuffer(ls.dofUbo, 0, dofScratch)

        const surfAuxView = buffers?.surfaceAux ?? ls.dummySurfAux
        if (
          !ls.dBgCoc || !ls.dBgGather
          || ls.dColor !== workSrc.color || ls.dDepth !== effDepth || ls.dSurfAux !== surfAuxView
          || ls.dCocOut !== ls.dofCocView || ls.dOut !== ls.dofOutView
        ) {
          ls.dColor = workSrc.color
          ls.dDepth = effDepth
          ls.dSurfAux = surfAuxView
          ls.dCocOut = ls.dofCocView
          ls.dOut = ls.dofOutView
          ls.dBgCoc = device.createBindGroup({
            layout: ls.dofLayout,
            entries: [
              { binding: 0, resource: { buffer: ls.dofUbo } },
              { binding: 1, resource: workSrc.color },
              { binding: 2, resource: effDepth },
              { binding: 3, resource: surfAuxView },
              { binding: 4, resource: ls.dummyColor },
              { binding: 5, resource: ls.dofCocView },
            ],
          })
          ls.dBgGather = device.createBindGroup({
            layout: ls.dofLayout,
            entries: [
              { binding: 0, resource: { buffer: ls.dofUbo } },
              { binding: 1, resource: workSrc.color },
              { binding: 2, resource: effDepth },
              { binding: 3, resource: surfAuxView },
              { binding: 4, resource: ls.dofCocView },
              { binding: 5, resource: ls.dofOutView },
            ],
          })
        }
        const pc = encoder.beginComputePass({ label: 'glow-dof-coc' })
        pc.setPipeline(ls.dofCocPipe)
        pc.setBindGroup(0, ls.dBgCoc)
        pc.dispatchWorkgroups(groupsX, groupsY)
        pc.end()

        const pg = encoder.beginComputePass({ label: 'glow-dof-gather' })
        pg.setPipeline(ls.dofGatherPipe)
        pg.setBindGroup(0, ls.dBgGather)
        pg.dispatchWorkgroups(groupsX, groupsY)
        pg.end()

        dofWorkSrc.texture = ls.dofOutTex
        dofWorkSrc.color = ls.dofOutView
        dofWorkSizeScratch[0] = srcW; dofWorkSizeScratch[1] = srcH
        dofWorkAllocScratch[0] = ls.capW; dofWorkAllocScratch[1] = ls.capH
        workSrc = dofWorkSrc
      }
    }

    const dayCurve = Math.pow(Math.max(0, 1 - night), 1.8)
    // Match the brighter GT7 midtones at noon. Fade out before twilight so the red lamp shoulder stays intact.
    const highSun = Math.max(0, 1 - lowSun)
    const noonScale = GT7 ? 1 - 0.20 * skyDay * highSun * highSun : 1
    const baseExposure = TONEMAP_ACES ? 0.43 : (NIGHT_EXPOSURE + (DAY_EXPOSURE - NIGHT_EXPOSURE) * dayCurve) * noonScale
    const exposure = exposureScale === 1.0 ? baseExposure : baseExposure * exposureScale
    lastExposure = exposure

    // Optional third-person combat optics Render Graph pass (0 passes / 0 ms when idle; calibrated to current exposure, #1566).
    if (isCombatOpticsActive(combatOptics)) {
      combatOpticsPass ??= createCombatOptics(device)
      workSrc = combatOpticsPass.apply(encoder, workSrc, combatOptics, exposure)
    } else if (combatOpticsPass) {
      combatOpticsPass.apply(encoder, workSrc, null, exposure)
    }

    // Optional high-speed driving & street-racing optics Render Graph pass (0 passes / 0 ms when idle, #1567).
    if (isDrivingOpticsActive(drivingOptics)) {
      drivingOpticsPass ??= createDrivingOptics(device)
      workSrc = drivingOpticsPass.apply(encoder, workSrc, drivingOptics, exposure)
    } else if (drivingOpticsPass) {
      drivingOpticsPass.apply(encoder, workSrc, null, exposure)
    }

    // Optional hot-asphalt heat mirage Render Graph pass (0 passes / 0 ms when idle/wet/night/Low, #1568).
    if (isAtmosphereOpticsActive(atmosphereOptics)) {
      atmosphereOpticsPass ??= createAtmosphereOptics(device)
      workSrc = atmosphereOpticsPass.apply(encoder, workSrc, atmosphereOptics)
    } else if (atmosphereOpticsPass) {
      atmosphereOpticsPass.apply(encoder, workSrc, null)
    }

    const { k, binds, spdBaseBg } = keep(workSrc)
    const alloc = workSrc.allocSize ?? workSrc.size
    const srcUvX = srcW / alloc[0], srcUvY = srcH / alloc[1]
    const srcStepX = 1 / alloc[0], srcStepY = 1 / alloc[1]
    // Size the bloom pyramid to the render resolution (#704) so sub-native scaling cuts bloom fill-rate & VRAM too,
    // while still reading the temporally-stable resolved HDR image.
    const bloomW = Math.max(1, Math.min(srcW, Math.round(workSrc.bloomSize?.[0] ?? srcW)))
    const bloomH = Math.max(1, Math.min(srcH, Math.round(workSrc.bloomSize?.[1] ?? srcH)))
    const brightStepX = srcUvX / bloomW, brightStepY = srcUvY / bloomH

    const qW = Math.max(1, Math.min(k.quarter[0], Math.ceil(bloomW / 4)))
    const qH = Math.max(1, Math.min(k.quarter[1], Math.ceil(bloomH / 4)))
    const qUvX = qW / k.quarter[0], qUvY = qH / k.quarter[1]
    const qStepX = 1 / k.quarter[0], qStepY = 1 / k.quarter[1]
    qActiveScratch[0] = qW; qActiveScratch[1] = qH
    const nightBloom = Math.min(1, night * 1.45)
    const bloomGain = 0.38 + nightBloom * 0.88
    const rcasSharp = Number.isFinite(rcas) ? Math.max(0, Math.min(1, rcas)) : 0
    const rainStr = rain > 0 ? rain * 0.4 : 0
    const compMask = (rcasSharp > 1e-4 ? 1 : 0) | (rainStr > 0 ? 2 : 0) | (scopeSize && effDepth ? 4 : 0)

    const srcClampX = Math.max(srcStepX * 0.5, srcUvX - srcStepX * 0.5)
    const srcClampY = Math.max(srcStepY * 0.5, srcUvY - srcStepY * 0.5)

    // 0: bright extraction UBO (used by optional albedo-preserving brightAlbedo pass)
    writeU(0, brightStepX, brightStepY, night, 0, 1, 1, 1, 1, srcUvX, srcUvY, srcClampX, srcClampY, 1, 1, exposure)
    // 3: final composite + folded RCAS + display transform + folded rain -> swapchain (#1182)
    writeU(
      3, grade[0], grade[1], bloomGain, Math.max(0, Math.min(1, drive)),
      tint[0], tint[1], tint[2], Math.max(-1, Math.min(1, drift)),
      srcUvX, srcUvY, srcClampX, srcClampY,
      qUvX, qUvY, exposure,
      rcasSharp, srcW / Math.max(1, srcH), time, rainStr,
      depthSize?.[0] ?? srcW, depthSize?.[1] ?? srcH, srcStepX, srcStepY, !!shelteredSize && !!effDepth,
    )

    // Pack shared-memory bloom SPD uniform (exposure at byte offset 28 overwritten by histogram when active).
    bloomSpdF32[0] = srcUvX; bloomSpdF32[1] = srcUvY; bloomSpdF32[2] = srcClampX; bloomSpdF32[3] = srcClampY
    bloomSpdF32[4] = brightStepX; bloomSpdF32[5] = brightStepY; bloomSpdF32[6] = night; bloomSpdF32[7] = exposure
    bloomSpdU32[8] = qW; bloomSpdU32[9] = qH; bloomSpdU32[10] = k.mipCount; bloomSpdF32[11] = night > 0 ? nightBloom : 0
    bloomSpdF32[12] = qStepX; bloomSpdF32[13] = qStepY
    bloomSpdF32[14] = Math.max(qStepX * 0.5, qUvX - qStepX * 0.5)
    bloomSpdF32[15] = Math.max(qStepY * 0.5, qUvY - qStepY * 0.5)
    device.queue.writeBuffer(bloomSpdUbo, 0, bloomSpdRaw)

    // ── 64-bin compute HDR log-luminance histogram auto-exposure (#1557) ──
    // Skip when time <= 0 (static tool/screenshot blits) so off-screen captures never disturb live eye adaptation state.
    if (autoExposureOn && time > 0) {
      const dt = lastEyeTime < 0 ? 0 : (time > lastEyeTime ? Math.min(time - lastEyeTime, 0.25) : 0)
      lastEyeTime = time
      const dayFactor = Math.max(0, Math.min(1, skyDay))
      // `time` (`rainTime`) already advances at `dt * worldRate`, so do not multiply by `gameRate` twice.
      const alphaDark = dt > 0 ? -Math.expm1(-dt / 1.15) : 0
      const alphaBright = dt > 0 ? -Math.expm1(-dt / 0.45) : 0
      // Stride 4 meters 1/16th of active pixels (~57k samples at 1280x720): flicker-free and lightweight on Mobile/Low.
      const stride = Math.min(srcW, srcH) >= 128 ? 4 : 2
      histU32[0] = srcW; histU32[1] = srcH; histU32[2] = stride
      histU32[3] = (resetEyeNext ? 1 : 0) | 2
      resetEyeNext = false
      // Log2 range [-8.0, 4.0] (12 EV), trimmed [10%, 90%] mean.
      histF32[4] = -8.0; histF32[5] = 1.0 / 12.0; histF32[6] = 0.10; histF32[7] = 0.90
      // Neutral deadband locks sunlit SF daylight strictly to 1.000x baseExposure (#1407); shifts down smoothly at night.
      histF32[8] = -4.80 + (-2.65 - -4.80) * dayFactor
      histF32[9] = -0.80 + (-0.07 - -0.80) * dayFactor
      histF32[10] = 0.45
      histF32[11] = 0.35
      histF32[12] = exposure
      histF32[13] = alphaDark
      histF32[14] = alphaBright
      histF32[15] = 1.85
      device.queue.writeBuffer(histUbo, 0, histRaw)

      let hBg = histGroups.get(workSrc.color)
      if (!hBg) {
        hBg = device.createBindGroup({
          label: 'glow-hist-bg',
          layout: histBgl,
          entries: [
            { binding: 0, resource: { buffer: histUbo } },
            { binding: 1, resource: workSrc.color },
            { binding: 2, resource: { buffer: histBins } },
            { binding: 3, resource: { buffer: eye } },
          ],
        })
        histGroups.set(workSrc.color, hBg)
      }
      const hp = encoder.beginComputePass({ label: 'glow-auto-exposure' })
      hp.setPipeline(histBuildPipe)
      hp.setBindGroup(0, hBg)
      const sampleW = Math.max(1, Math.ceil(srcW / stride))
      const sampleH = Math.max(1, Math.ceil(srcH / stride))
      hp.dispatchWorkgroups((sampleW + 15) >>> 4, (sampleH + 15) >>> 4, 1)
      hp.setPipeline(histReducePipe)
      hp.setBindGroup(0, hBg)
      hp.dispatchWorkgroups(1, 1, 1)
      hp.end()
      encoder.copyBufferToBuffer(eye, 0, bloomSpdUbo, BLOOM_SPD_EXPOSURE_OFFSET, 4)
      encoder.copyBufferToBuffer(eye, 0, blocks[0], EXPOSURE_OFFSET, 4)
      encoder.copyBufferToBuffer(eye, 0, blocks[3], EXPOSURE_OFFSET, 4)
    }

    // ── Shared-memory Single-Pass Downsampler (SPD) Bloom Pyramid + Tent Upsample (#1557) ──
    const wgSpdX = (qW + 15) >>> 4
    const wgSpdY = (qH + 15) >>> 4
    if (ls && wantAlbedoBloom && buffers?.surfaceAux) {
      const baFlags = (buffers.vis1 ? 1 : 0) | (effDepth ? 2 : 0)
      brightAuxScratch[0] = auxW; brightAuxScratch[1] = auxH; brightAuxScratch[2] = baFlags; brightAuxScratch[3] = 1
      device.queue.writeBuffer(ls.brightAuxUbo, 0, brightAuxScratch)
      const baVis1 = buffers.vis1 ?? ls.dummyVis1
      const baDepth = effDepth ?? ls.dummyDepth
      if (!ls.baBind || ls.baSurfAux !== buffers.surfaceAux || ls.baVis1 !== baVis1 || ls.baDepth !== baDepth) {
        ls.baSurfAux = buffers.surfaceAux
        ls.baVis1 = baVis1
        ls.baDepth = baDepth
        ls.baBind = device.createBindGroup({
          layout: ls.brightAuxLayout,
          entries: [
            { binding: 0, resource: { buffer: ls.brightAuxUbo } },
            { binding: 1, resource: buffers.surfaceAux },
            { binding: 2, resource: baVis1 },
            { binding: 3, resource: baDepth },
          ],
        })
      }
      const baBind = ls.baBind
      const pb = encoder.beginRenderPass({ label: 'glow-bloom-bright', colorAttachments: [{ view: k.pyrMipViews[0], loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      pb.setViewport(0, 0, qActiveScratch[0], qActiveScratch[1], 0, 1)
      pb.setScissorRect(0, 0, qActiveScratch[0], qActiveScratch[1])
      pb.setPipeline(ls.brightAlbedoPipe)
      pb.setBindGroup(0, binds[0])
      pb.setBindGroup(1, baBind)
      pb.draw(3)
      pb.end()

      const bp = encoder.beginComputePass({ label: 'glow-bloom-spd-albedo' })
      if (k.mipCount > 1) {
        bp.setPipeline(bloomSpdMip0Pipe)
        bp.setBindGroup(0, k.spdMip0Bg)
        bp.dispatchWorkgroups(wgSpdX, wgSpdY, 1)
      }
      bp.setPipeline(bloomUpsamplePipe)
      bp.setBindGroup(0, k.spdUpsampleBg)
      bp.dispatchWorkgroups((qW + 7) >>> 3, (qH + 7) >>> 3, 1)
      bp.end()
    } else {
      const bp = encoder.beginComputePass({ label: 'glow-bloom-spd' })
      bp.setPipeline(bloomSpdPipe)
      bp.setBindGroup(0, spdBaseBg)
      bp.dispatchWorkgroups(wgSpdX, wgSpdY, 1)
      bp.setPipeline(bloomUpsamplePipe)
      bp.setBindGroup(0, k.spdUpsampleBg)
      bp.dispatchWorkgroups((qW + 7) >>> 3, (qH + 7) >>> 3, 1)
      bp.end()
    }
    // The resolved picture can alternate between temporal history textures.
    // Cache each scene/depth pair, keeping the ordinary bloom bindings unchanged.
    let composite = binds[3]
    if (depthSize && effDepth) {
      let byDepth = scopeBinds.get(composite)
      if (!byDepth) { byDepth = new WeakMap(); scopeBinds.set(composite, byDepth) }
      let group = byDepth.get(effDepth)
      if (!group) {
        group = bind(workSrc.color, k.spreadView, blocks[3], effDepth)
        byDepth.set(effDepth, group)
      }
      composite = group
    }

    // Composite priority (#1491):
    // - Full spell takeovers (`fxNeedsFullPass`) run `lastFx`;
    // - Active Look Themes run `lastLook`, layering transient FX (`doom` hit flashes, `white`, `blaze`, `haze`, `shock`) via `lastFxOverlay` so brief hits never drop the look;
    // - Skyscraper portals (`portal`) use the single-pass `lastPortal` fast path when neither FX nor Look ran, or apply `applyPortalMask` on top so portals are never silently dropped.
    if (fx && !fxBuilding) void warmFx()
    const hasLiveFx = Boolean(fx && fxPass && fxLive(fx))
    const hasLook = Boolean(ls && look && wantLookComposite)
    const runFullFx = hasLiveFx && (!hasLook || fxNeedsFullPass(fx!))
    const getFxBind = (fp: FxPass): GPUBindGroup => {
      const view = effDepth ?? fp.none
      let bg = fp.binds.get(view)
      if (!bg) {
        bg = device.createBindGroup({
          layout: fp.layout,
          entries: [{ binding: 0, resource: { buffer: fp.block } }, { binding: 1, resource: view }, { binding: 2, resource: fp.runes }],
        })
        fp.binds.set(view, bg)
      }
      return bg
    }
    const getPortalBind = (pm: PortalMask): GPUBindGroup => {
      let bg = portalBinds.get(pm.view)
      if (!bg) {
        bg = device.createBindGroup({
          layout: portalLayout,
          entries: [{ binding: 0, resource: pm.view }, { binding: 1, resource: { buffer: portalBlock } }],
        })
        portalBinds.set(pm.view, bg)
      }
      portalScratch[0] = pm.uvMax[0]; portalScratch[1] = pm.uvMax[1]
      portalScratch[2] = pm.uvClamp[0]; portalScratch[3] = pm.uvClamp[1]
      device.queue.writeBuffer(portalBlock, 0, portalScratch)
      return bg
    }

    if (runFullFx) {
      const fp = fxPass!
      const bg = getFxBind(fp)
      writeFx(fp, fx!, srcW, srcH, !!effDepth)
      const p = encoder.beginRenderPass({ label: 'glow-fx', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      if (scope === 'warm') fxPipeFor(fp, compMask | 4)
      p.setPipeline(fxPipeFor(fp, compMask))
      p.setBindGroup(0, composite)
      p.setBindGroup(1, bg)
      p.draw(3)
      p.end()
    } else if (hasLook) {
      const l = ls!
      const hasVis = Boolean(buffers?.vis0 && buffers?.vis1)
      const hasSurfAux = Boolean(buffers?.surfaceAux)
      const hasVel = Boolean(buffers?.velocity)
      const hasDepth = Boolean(effDepth)
      packLookUniforms(lookScratch, look!, srcW, srcH, auxW, auxH, hasVis, hasSurfAux, hasVel, hasDepth, look!.time ?? time)
      device.queue.writeBuffer(l.lookUbo, 0, lookScratch)
      const lVis0 = buffers?.vis0 ?? l.dummyVis0
      const lVis1 = buffers?.vis1 ?? l.dummyVis1
      const lSurfAux = buffers?.surfaceAux ?? l.dummySurfAux
      const lVel = buffers?.velocity ?? l.dummyVel
      const lDepth = effDepth ?? l.dummyDepth
      if (!l.lBind || l.lVis0 !== lVis0 || l.lVis1 !== lVis1 || l.lSurfAux !== lSurfAux || l.lVel !== lVel || l.lDepth !== lDepth) {
        l.lVis0 = lVis0
        l.lVis1 = lVis1
        l.lSurfAux = lSurfAux
        l.lVel = lVel
        l.lDepth = lDepth
        l.lBind = device.createBindGroup({
          layout: l.lookLayout,
          entries: [
            { binding: 0, resource: { buffer: l.lookUbo } },
            { binding: 1, resource: lVis0 },
            { binding: 2, resource: lVis1 },
            { binding: 3, resource: lSurfAux },
            { binding: 4, resource: lVel },
            { binding: 5, resource: lDepth },
          ],
        })
      }
      const p = encoder.beginRenderPass({ label: 'glow-look', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      if (scope === 'warm') lookPipeFor(l, compMask | 4)
      p.setPipeline(lookPipeFor(l, compMask))
      p.setBindGroup(0, composite)
      p.setBindGroup(1, l.lBind)
      p.draw(3)
      p.end()
      if (hasLiveFx) {
        const fp = fxPass!
        const bg = getFxBind(fp)
        writeFx(fp, fx!, srcW, srcH, !!effDepth)
        if (scope === 'warm') fxOverlayPipeFor(fp, compMask | 4)
        const po = encoder.beginRenderPass({ label: 'glow-fx-overlay', colorAttachments: [{ view: to, loadOp: 'load', storeOp: 'store' }] })
        po.setPipeline(fxOverlayPipeFor(fp, compMask))
        po.setBindGroup(0, composite)
        po.setBindGroup(1, bg)
        po.draw(3)
        po.end()
      }
    } else if (portal) {
      if (scope === 'warm') warmPortal(compMask | 4)
      const pPipe = portalPipeFor(compMask)
      if (pPipe) {
        const bg = getPortalBind(portal)
        const p = encoder.beginRenderPass({ label: 'glow-portal', colorAttachments: [{ view: to, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
        p.setPipeline(pPipe)
        p.setBindGroup(0, composite)
        p.setBindGroup(1, bg)
        p.draw(3)
        p.end()
      } else {
        pass(encoder, lastPipeFor(compMask), composite, to)
      }
    } else {
      if (scope === 'warm') lastPipeFor(compMask | 4)
      pass(encoder, lastPipeFor(compMask), composite, to)
    }

    // Preserve active skyscraper portal cutout after `lastFx` or `lastLook` rendered to `to`.
    if (portal && (runFullFx || hasLook)) {
      if (scope === 'warm') warmPortal(compMask | 4)
      const pmPipe = portalMaskPipeFor(compMask)
      if (pmPipe) {
        const bg = getPortalBind(portal)
        const pm = encoder.beginRenderPass({ label: 'glow-portal-mask', colorAttachments: [{ view: to, loadOp: 'load', storeOp: 'store' }] })
        pm.setPipeline(pmPipe)
        pm.setBindGroup(0, composite)
        pm.setBindGroup(1, bg)
        pm.draw(3)
        pm.end()
      }
    }
  }

  const destroy = () => {
    destroyed = true
    kept?.pyrTex.destroy()
    kept?.spreadTex.destroy()
    kept = null
    for (const t of spdScratchTexs) t.destroy()
    for (const b of blocks) b.destroy()
    histUbo.destroy()
    histBins.destroy()
    eye.destroy()
    bloomSpdUbo.destroy()
    portalBlock.destroy()
    emptyDepth.destroy()
    if (fxPass) {
      fxPass.block.destroy()
      fxPass.runeTex.destroy()
      fxPass = null
    }
    if (combatOpticsPass) {
      combatOpticsPass.destroy()
      combatOpticsPass = null
    }
    if (drivingOpticsPass) {
      drivingOpticsPass.destroy()
      drivingOpticsPass = null
    }
    if (atmosphereOpticsPass) {
      atmosphereOpticsPass.destroy()
      atmosphereOpticsPass = null
    }
    if (lookState) {
      lookState.lookUbo.destroy()
      lookState.brightAuxUbo.destroy()
      lookState.motionUbo.destroy()
      lookState.dofUbo.destroy()
      lookState.dummyVis0Tex.destroy()
      lookState.dummyVis1Tex.destroy()
      lookState.dummySurfAuxTex.destroy()
      lookState.dummyVelTex.destroy()
      lookState.dummyDepthTex.destroy()
      lookState.dummyColorTex.destroy()
      lookState.tileMaxTex?.destroy()
      lookState.neighborMaxTex?.destroy()
      lookState.motionOutTex?.destroy()
      lookState.dofCocTex?.destroy()
      lookState.dofOutTex?.destroy()
      lookState = null
    }
  }

  const warmFirst5m = async (opts?: { readonly optics?: boolean; readonly scope?: boolean }): Promise<void> => {
    if (destroyed) return
    const masks = opts?.scope ? [2, 3, 4, 5, 6, 7] : [2, 3]
    const pending: Promise<unknown>[] = masks
      .filter((mask) => !lastPipes[mask] && !lastMaking[mask])
      .map((mask) => {
        lastMaking[mask] = true
        return createRenderPipelineAsync(device, {
          label: `glow last${variantLabel(mask)}`,
          layout: basePipeLayout,
          vertex: { module: glowMod, entryPoint: 'vs' },
          fragment: { module: glowMod, entryPoint: 'last', constants: compositeConstants(mask), targets: [{ format: gpu.format }] },
        }, { warmPhase: 'first5m' }).then(
          (p) => { lastPipes[mask] = p },
          (e) => { lastMaking[mask] = false; console.error('glow last first5m warm failed', e) },
        )
      })
    if (opts?.optics && typeof device.createComputePipelineAsync === 'function') {
      drivingOpticsPass ??= createDrivingOptics(device)
      combatOpticsPass ??= createCombatOptics(device)
      pending.push(drivingOpticsPass.whenReady(), combatOpticsPass.whenReady())
    }
    await Promise.all(pending)
  }

  return Object.assign(draw, {
    warmFirst5m,
    warmFx,
    warmLook,
    setExposureScale,
    setAutoExposure: (enabled: boolean) => {
      if (enabled && !autoExposureOn) { resetEyeNext = true; lastEyeTime = -1 }
      autoExposureOn = enabled
    },
    resetAutoExposure: () => { resetEyeNext = true; lastEyeTime = -1 },
    exposureBuffer: eye,
    bloomPyramidTexture: () => kept?.pyrTex ?? null,
    exposure: () => lastExposure,
    combatOpticsStats: () => combatOpticsPass?.stats() ?? null,
    drivingOpticsStats: () => drivingOpticsPass?.stats() ?? null,
    atmosphereOpticsStats: () => atmosphereOpticsPass?.stats() ?? null,
    destroy,
  })
}
