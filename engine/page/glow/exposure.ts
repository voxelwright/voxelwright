// Exposure: day and night levels and the 64-bin compute log-luminance histogram that adapts the eye (#1557, #1603).
import { query } from './tonemap.ts'
import type { GlowState } from './state.ts'
import { shader } from '../../probe/gpu.ts'
import { BLOOM_SPD_WGSL } from './bloom.ts'
import { createComputePipelineAsync } from '../pipeline-registry.ts'

export const ADAPT = query?.get('adapt') !== '0'

/** Base scene exposure before display mapping: keeps midday asphalt/shadows deep while holding sunlit whites & clouds crisp. */
export const DAY_EXPOSURE = 1.08

export const NIGHT_EXPOSURE = 0.65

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

export const UNIFORM_BYTES = 96

export const EXPOSURE_OFFSET = 60

export async function createExposureAndBloom(gs: GlowState): Promise<void> {
  gs.sampler = gs.device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' })

  gs.blocks = Array.from({ length: 8 }, () => gs.device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }))

  // ── 64-bin compute HDR log-luminance histogram auto-exposure (#1557) ──
  gs.histBgl = gs.device.createBindGroupLayout({
    label: 'glow-hist-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 64 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    ],
  })
  const histPl = gs.device.createPipelineLayout({ label: 'glow-hist-pl', bindGroupLayouts: [gs.histBgl] })
  // ── Shared-memory Single-Pass Downsampler (SPD) for the 4-mip bloom pyramid (#1557) ──
  gs.bloomSpdBgl = gs.device.createBindGroupLayout({
    label: 'glow-bloom-spd-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', minBindingSize: 64 } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, sampler: {} },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: gs.small } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: gs.small } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: gs.small } },
      { binding: 6, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: gs.small } },
    ],
  })
  const bloomSpdPl = gs.device.createPipelineLayout({ label: 'glow-bloom-spd-pl', bindGroupLayouts: [gs.bloomSpdBgl] })

  const [histMod, bloomSpdMod] = await Promise.all([
    shader(gs.device, 'glow-hist-exposure', HIST_EXPOSURE_WGSL),
    shader(gs.device, 'glow-bloom-spd', BLOOM_SPD_WGSL),
  ])
  const __glow2 = await Promise.all([
    createComputePipelineAsync(gs.device, { label: 'glow-hist-build', layout: histPl, compute: { module: histMod, entryPoint: 'cs_hist_build' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(gs.device, { label: 'glow-hist-reduce', layout: histPl, compute: { module: histMod, entryPoint: 'cs_hist_reduce' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(gs.device, { label: 'glow-bloom-spd', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_spd' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(gs.device, { label: 'glow-bloom-spd-mip0', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_spd_mip0' } }, { warmPhase: 'boot' }),
    createComputePipelineAsync(gs.device, { label: 'glow-bloom-upsample', layout: bloomSpdPl, compute: { module: bloomSpdMod, entryPoint: 'cs_bloom_upsample' } }, { warmPhase: 'boot' }),
  ])
  gs.histBuildPipe = __glow2[0]
  gs.histReducePipe = __glow2[1]
  gs.bloomSpdPipe = __glow2[2]
  gs.bloomSpdMip0Pipe = __glow2[3]
  gs.bloomUpsamplePipe = __glow2[4]

  gs.histUbo = gs.device.createBuffer({ label: 'glow-hist-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  gs.histBins = gs.device.createBuffer({ label: 'glow-hist-bins', size: 64 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
  gs.eye = gs.device.createBuffer({ label: 'glow-eye-exposure', size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST })
  gs.device.queue.writeBuffer(gs.eye, 0, new Float32Array([DAY_EXPOSURE, 1.0, -1.5, 1.0]))
  gs.histGroups = new WeakMap<GPUTextureView, GPUBindGroup>()
  gs.histRaw = new ArrayBuffer(64)
  gs.histU32 = new Uint32Array(gs.histRaw)
  gs.histF32 = new Float32Array(gs.histRaw)
  gs.autoExposureOn = gs.opts?.autoExposure ?? ADAPT
  gs.resetEyeNext = false
  gs.lastEyeTime = -1
  gs.lastEyeWall = -1

  gs.bloomSpdUbo = gs.device.createBuffer({ label: 'glow-bloom-spd-u', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
  gs.bloomSpdRaw = new ArrayBuffer(64)
  gs.bloomSpdF32 = new Float32Array(gs.bloomSpdRaw)
  gs.bloomSpdU32 = new Uint32Array(gs.bloomSpdRaw)
  gs.BLOOM_SPD_EXPOSURE_OFFSET = 28

  // 4 disjoint 1x1 write-only scratch textures keep unused SPD storage bindings strictly non-aliasing.
  gs.spdScratchTexs = Array.from({ length: 4 }, (_, i) => gs.device.createTexture({
    label: `glow-spd-scratch-${i}`,
    size: [1, 1],
    format: gs.small,
    usage: GPUTextureUsage.STORAGE_BINDING,
  }))
  gs.spdScratchViews = gs.spdScratchTexs.map((t) => t.createView())
  gs.scratch = new Float32Array(24)
  gs.qActiveScratch = [1, 1]
  gs.motionWorkSizeScratch = [1, 1]
  gs.motionWorkAllocScratch = [1, 1]
  gs.dofWorkSizeScratch = [1, 1]
  gs.dofWorkAllocScratch = [1, 1]
  gs.motionWorkSrc = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: gs.motionWorkSizeScratch,
    allocSize: gs.motionWorkAllocScratch,
  }
  gs.dofWorkSrc = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: gs.dofWorkSizeScratch,
    allocSize: gs.dofWorkAllocScratch,
  }
}
