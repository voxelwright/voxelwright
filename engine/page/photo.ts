// 32x-64x Frozen-World Cinema Photo Mode Accumulator (#601).
//
// Builds cleanly on top of `taa.ts` (64-sample Halton(2, 3) sub-pixel jitter) and `glow.ts`
// (surface-locked Look Themes, halo-free DoF, bright-lamp anamorphic bokeh, albedo-preserving bloom, AgX):
//   - Freezes the camera/world and accumulates 32 to 64 jittered linear HDR frames in full `rgba32float`
//     running-sum precision (zero float16 quantization drift across 64 samples).
//   - Outputs a normalized `rgba16float` `GlowSource` every sample so progressive convergence renders live
//     and look themes / exposure EV / halo-free DoF / anamorphic bokeh can be tweaked interactively even
//     after all 64 samples have converged.
import { shader } from '../probe/gpu.ts'
import type { GlowSource } from './glow.ts'
import type { DofSettings, GlowLookInput, LookBuffers, LookThemeId } from './looks.ts'
import { halton64Jitter, halton64JitterNdc } from './taa-config.ts'
import { createComputePipelineAsync } from './pipeline-registry.ts'

export const PHOTO_MIN_SAMPLES = 32
export const PHOTO_MAX_SAMPLES = 64
export const PHOTO_DEFAULT_SAMPLES = 64

export function clampPhotoSamples(samples: number): number {
  return Math.max(PHOTO_MIN_SAMPLES, Math.min(PHOTO_MAX_SAMPLES, Math.round(samples)))
}

export interface PhotoConfig {
  /** Target Halton(2, 3) supersampling count in `[32, 64]` (default `64`). */
  readonly targetSamples: number
  /** Active Look Theme applied during finishing (can be switched live after convergence). */
  readonly theme: LookThemeId
  /** Halo-free Depth of Field + bright-lamp anamorphic bokeh settings. */
  readonly dof: DofSettings
  /** Exposure offset in EV stops (`-3..+3`, default `0`). */
  readonly exposureEv: number
  /** Cinema widescreen letterbox aspect (`0` = full frame, e.g. `2.39` for cinemascope). */
  readonly letterbox: number
  /** Architectural ink outline opacity scale (`0..2`, default `1`). */
  readonly inkScale: number
}

export interface PhotoPresetSpec {
  readonly id: string
  readonly label: string
  readonly config: PhotoConfig
}

export const DEFAULT_PHOTO_DOF: DofSettings = {
  enabled: true,
  focusDepth: 140,
  aperture: 6.5,
  focusRange: 14,
  anamorphicRatio: 1.85,
  bokehBoost: 1.8,
}

export const DEFAULT_PHOTO_CONFIG: PhotoConfig = {
  targetSamples: PHOTO_DEFAULT_SAMPLES,
  theme: 'natural',
  dof: DEFAULT_PHOTO_DOF,
  exposureEv: 0,
  letterbox: 0,
  inkScale: 1,
}

export const PHOTO_PRESETS: readonly PhotoPresetSpec[] = [
  {
    id: 'cinema64',
    label: 'Cinema 64x Anamorphic',
    config: {
      targetSamples: 64,
      theme: 'natural',
      dof: { enabled: true, focusDepth: 140, aperture: 7.5, focusRange: 12, anamorphicRatio: 2.1, bokehBoost: 2.2 },
      exposureEv: 0,
      letterbox: 2.39,
      inkScale: 1,
    },
  },
  {
    id: 'portrait32',
    label: 'Fast 32x Portrait',
    config: {
      targetSamples: 32,
      theme: 'natural',
      dof: { enabled: true, focusDepth: 90, aperture: 9.0, focusRange: 10, anamorphicRatio: 1.0, bokehBoost: 1.5 },
      exposureEv: 0.15,
      letterbox: 0,
      inkScale: 1,
    },
  },
  {
    id: 'spiderverse64',
    label: 'Comic Cover 64x',
    config: {
      targetSamples: 64,
      theme: 'spiderverse',
      dof: { enabled: true, focusDepth: 160, aperture: 4.5, focusRange: 20, anamorphicRatio: 1.0, bokehBoost: 1.4 },
      exposureEv: 0,
      letterbox: 0,
      inkScale: 1.1,
    },
  },
  {
    id: 'ghibli64',
    label: 'Painterly Still 64x',
    config: {
      targetSamples: 64,
      theme: 'ghibli',
      dof: { enabled: true, focusDepth: 180, aperture: 4.0, focusRange: 24, anamorphicRatio: 1.0, bokehBoost: 1.4 },
      exposureEv: 0.1,
      letterbox: 0,
      inkScale: 1.0,
    },
  },
  {
    id: 'noir64',
    label: 'Noir Frame 64x',
    config: {
      targetSamples: 64,
      theme: 'noir',
      dof: { enabled: true, focusDepth: 130, aperture: 7.0, focusRange: 14, anamorphicRatio: 2.0, bokehBoost: 2.0 },
      exposureEv: -0.1,
      letterbox: 2.39,
      inkScale: 1.05,
    },
  },
] as const

export interface PhotoJitterSample {
  /** Zero-based sample index (`0..63`) used to query `HALTON_64`. */
  readonly sampleIndex: number
  /** Sub-pixel offset `[jx, jy]` in `[-0.5, 0.5]` render pixels. */
  readonly jitter: readonly [number, number]
  /** WebGPU clip/NDC jitter `[+2*jx/w, -2*jy/h]` ready for marcher & rasterizer passes. */
  readonly ndc: readonly [number, number]
}

export interface PhotoAccumulateInput {
  /** Linear HDR jittered sample color (`rgba16float` or `rg11b10ufloat`, active `renderSize` inside `allocSize`). */
  readonly color: GPUTextureView
  /** Active rendered pixels `[width, height]` inside `color`. */
  readonly renderSize: readonly [number, number]
  /** Allocated dimensions `[width, height]` of `color`. */
  readonly allocSize: readonly [number, number]
  /** Target output resolution `[width, height]` (defaults to `renderSize`). */
  readonly outputSize?: readonly [number, number]
  /** Force reset of the running linear HDR accumulation buffer before adding this sample. */
  readonly reset?: boolean
}

export interface PhotoStats {
  readonly active: boolean
  readonly samplesAccumulated: number
  readonly targetSamples: number
  readonly progress: number
  readonly converged: boolean
  readonly reallocs: number
  readonly capacity: readonly [number, number]
  readonly outputSize: readonly [number, number]
}

export interface PhotoModePass {
  /** Enters frozen Cinema Photo Mode, applying optional config overrides and resetting accumulation. */
  begin(config?: Partial<PhotoConfig>): void
  /** Updates theme, DoF, EV, letterbox, or target sample count without clearing converged linear HDR samples. */
  configure(patch: Partial<PhotoConfig>): void
  /** Returns the Halton(2, 3) pixel and NDC jitter for the next supersampled frame. */
  nextJitter(renderWidth: number, renderHeight: number): PhotoJitterSample
  /** Accumulates one jittered linear HDR render into the `rgba32float` running sum and outputs normalized `rgba16float`. */
  accumulate(encoder: GPUCommandEncoder, input: PhotoAccumulateInput, timing?: GPUComputePassTimestampWrites): GPUTextureView
  /** Builds a `GlowLookInput` with Photo Mode's theme, halo-free DoF, anamorphic bokeh, EV, and `motionBlur: 0`. */
  buildLookOptions(buffers?: LookBuffers | null, extra?: Partial<GlowLookInput>): GlowLookInput
  /** Normalized linear HDR `GlowSource` ready to pass directly into `glow(...)`. */
  readonly source: GlowSource
  /** Underlying normalized `rgba16float` output texture. */
  readonly texture: GPUTexture
  readonly active: boolean
  readonly converged: boolean
  readonly progress: number
  readonly config: PhotoConfig
  /** Clears the accumulated sample buffer while staying in Photo Mode (e.g. after moving the photo camera). */
  reset(): void
  /** Leaves Photo Mode and resets sample counter. */
  end(): void
  stats(): PhotoStats
  destroy(): void
}

const PHOTO_PARAMS_BYTES = 32 // 2 vec4f
const PHOTO_ACCUM_WGSL = /* wgsl */ `
struct PhotoParams {
  // xy: renderSize, zw: outputSize
  sizes: vec4f,
  // xy: uvScale (renderSize / allocSize), z: prevCount (0 = reset/first sample), w: invNewCount (1 / (prevCount + 1))
  accum: vec4f,
}

@group(0) @binding(0) var<uniform> pp: PhotoParams;
@group(0) @binding(1) var srcColorTex: texture_2d<f32>;
@group(0) @binding(2) var prevAccumTex: texture_2d<f32>;
@group(0) @binding(3) var linSamp: sampler;
@group(0) @binding(4) var accumOut: texture_storage_2d<rgba32float, write>;
@group(0) @binding(5) var resolvedOut: texture_storage_2d<rgba16float, write>;

fn photoCleanRgb(c: vec3f) -> vec3f {
  let nonNeg = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(65000.0), nonNeg, nonNeg <= vec3f(65000.0));
}

@compute @workgroup_size(8, 8)
fn cs_photo_accum(@builtin(global_invocation_id) gid: vec3u) {
  let outSizeF = max(pp.sizes.zw, vec2f(1.0));
  let outSizeI = vec2i(outSizeF);
  let px = vec2i(gid.xy);
  if (px.x >= outSizeI.x || px.y >= outSizeI.y) { return; }

  let renderSizeF = max(pp.sizes.xy, vec2f(1.0));
  let sameSize = abs(renderSizeF.x - outSizeF.x) < 0.5 && abs(renderSizeF.y - outSizeF.y) < 0.5;
  var curRgb = vec3f(0.0);
  if (sameSize) {
    let rMax = vec2i(renderSizeF) - vec2i(1, 1);
    curRgb = photoCleanRgb(textureLoad(srcColorTex, clamp(px, vec2i(0), rMax), 0).rgb);
  } else {
    let uv = (vec2f(px) + 0.5) / outSizeF;
    let invAlloc = pp.accum.xy / renderSizeF;
    let suv = clamp(uv * pp.accum.xy, invAlloc * 0.5, max(invAlloc * 0.5, pp.accum.xy - invAlloc * 0.5));
    curRgb = photoCleanRgb(textureSampleLevel(srcColorTex, linSamp, suv, 0.0).rgb);
  }

  let prevCount = pp.accum.z;
  var prevSum = vec3f(0.0);
  if (prevCount > 0.5) {
    prevSum = max(textureLoad(prevAccumTex, px, 0).rgb, vec3f(0.0));
  }

  let nextSum = prevSum + curRgb;
  let nextMean = photoCleanRgb(nextSum * pp.accum.w);

  textureStore(accumOut, px, vec4f(nextSum, prevCount + 1.0));
  textureStore(resolvedOut, px, vec4f(nextMean, 1.0));
}
`

const ACCUM_USAGE = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING
const OUT_USAGE = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC

/**
 * Creates a persistent, zero-GC 32x-64x Cinema Photo Mode supersampling accumulator on WebGPU.
 * Uses full `rgba32float` ping-pong accumulation sums paired with a normalized `rgba16float` `GlowSource`.
 */
export async function createPhotoMode(
  device: GPUDevice,
  maxOutputSize: readonly [number, number],
): Promise<PhotoModePass> {
  const mod = await shader(device, 'photo-accum', PHOTO_ACCUM_WGSL)
  const bindLayout = device.createBindGroupLayout({
    label: 'photo-accum-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const pipeline = await createComputePipelineAsync(device, {
    label: 'photo-accum',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bindLayout] }),
    compute: { module: mod, entryPoint: 'cs_photo_accum' },
  }, { warmPhase: 'lazy' })
  const sampler = device.createSampler({
    label: 'photo-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })
  const ubo = device.createBuffer({
    label: 'photo-params',
    size: PHOTO_PARAMS_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uboScratch = new Float32Array(8)

  let capW = Math.max(1, Math.round(maxOutputSize[0]))
  let capH = Math.max(1, Math.round(maxOutputSize[1]))
  const makeAccum = (label: string, w: number, h: number) =>
    device.createTexture({ label, size: [w, h], format: 'rgba32float', usage: ACCUM_USAGE })
  const makeOut = (w: number, h: number) =>
    device.createTexture({ label: 'photo-out', size: [w, h], format: 'rgba16float', usage: OUT_USAGE })

  let accumTex: [GPUTexture, GPUTexture] = [makeAccum('photo-accum-0', capW, capH), makeAccum('photo-accum-1', capW, capH)]
  let accumView: [GPUTextureView, GPUTextureView] = [accumTex[0].createView(), accumTex[1].createView()]
  let outTex: GPUTexture = makeOut(capW, capH)
  let outView: GPUTextureView = outTex.createView()

  let readIdx: 0 | 1 = 0
  let active = false
  let samplesAccumulated = 0
  let reallocs = 0
  let lastOutW = capW
  let lastOutH = capH
  let destroyed = false

  let config: PhotoConfig = {
    ...DEFAULT_PHOTO_CONFIG,
    dof: { ...DEFAULT_PHOTO_DOF },
  }

  let cachedSrc: GPUTextureView | null = null
  let cachedBinds: [GPUBindGroup, GPUBindGroup] | null = null

  const ensureCapacity = (outW: number, outH: number) => {
    if (outW <= capW && outH <= capH) return
    capW = Math.max(capW, outW)
    capH = Math.max(capH, outH)
    accumTex[0].destroy()
    accumTex[1].destroy()
    outTex.destroy()
    accumTex = [makeAccum('photo-accum-0', capW, capH), makeAccum('photo-accum-1', capW, capH)]
    accumView = [accumTex[0].createView(), accumTex[1].createView()]
    outTex = makeOut(capW, capH)
    outView = outTex.createView()
    cachedSrc = null
    cachedBinds = null
    samplesAccumulated = 0
    reallocs++
  }

  const getBinds = (src: GPUTextureView): [GPUBindGroup, GPUBindGroup] => {
    if (cachedBinds && cachedSrc === src) return cachedBinds
    cachedSrc = src
    cachedBinds = [
      device.createBindGroup({
        label: 'photo-accum-0to1',
        layout: bindLayout,
        entries: [
          { binding: 0, resource: { buffer: ubo } },
          { binding: 1, resource: src },
          { binding: 2, resource: accumView[0] },
          { binding: 3, resource: sampler },
          { binding: 4, resource: accumView[1] },
          { binding: 5, resource: outView },
        ],
      }),
      device.createBindGroup({
        label: 'photo-accum-1to0',
        layout: bindLayout,
        entries: [
          { binding: 0, resource: { buffer: ubo } },
          { binding: 1, resource: src },
          { binding: 2, resource: accumView[1] },
          { binding: 3, resource: sampler },
          { binding: 4, resource: accumView[0] },
          { binding: 5, resource: outView },
        ],
      }),
    ]
    return cachedBinds
  }

  const applyConfig = (patch: Partial<PhotoConfig> | undefined) => {
    if (!patch) return
    config = {
      targetSamples: patch.targetSamples !== undefined ? clampPhotoSamples(patch.targetSamples) : config.targetSamples,
      theme: patch.theme ?? config.theme,
      dof: patch.dof ? { ...config.dof, ...patch.dof } : config.dof,
      exposureEv: patch.exposureEv !== undefined ? Math.max(-3, Math.min(3, patch.exposureEv)) : config.exposureEv,
      letterbox: patch.letterbox !== undefined ? Math.max(0, patch.letterbox) : config.letterbox,
      inkScale: patch.inkScale !== undefined ? Math.max(0, Math.min(2, patch.inkScale)) : config.inkScale,
    }
  }

  const self: PhotoModePass = {
    get texture() {
      return outTex
    },
    get source(): GlowSource {
      return {
        texture: outTex,
        color: outView,
        size: [lastOutW, lastOutH] as const,
        allocSize: [capW, capH] as const,
      }
    },
    get active() {
      return active
    },
    get converged() {
      return samplesAccumulated >= config.targetSamples
    },
    get progress() {
      return Math.min(1, samplesAccumulated / Math.max(1, config.targetSamples))
    },
    get config() {
      return config
    },
    begin(initial) {
      applyConfig(initial)
      active = true
      samplesAccumulated = 0
    },
    configure(patch) {
      applyConfig(patch)
    },
    nextJitter(renderWidth, renderHeight) {
      const sampleIndex = samplesAccumulated % PHOTO_MAX_SAMPLES
      return {
        sampleIndex,
        jitter: halton64Jitter(sampleIndex),
        ndc: halton64JitterNdc(sampleIndex, renderWidth, renderHeight),
      }
    },
    accumulate(encoder, input, timing) {
      if (destroyed) throw new Error('PhotoModePass was destroyed')
      const allocW = Math.max(1, Math.round(input.allocSize[0]))
      const allocH = Math.max(1, Math.round(input.allocSize[1]))
      const renderW = Math.max(1, Math.min(allocW, Math.round(input.renderSize[0])))
      const renderH = Math.max(1, Math.min(allocH, Math.round(input.renderSize[1])))
      const outW = Math.max(1, Math.round(input.outputSize ? input.outputSize[0] : renderW))
      const outH = Math.max(1, Math.round(input.outputSize ? input.outputSize[1] : renderH))

      ensureCapacity(outW, outH)

      const sizeChanged = samplesAccumulated > 0 && (outW !== lastOutW || outH !== lastOutH)
      const prevCount = input.reset || sizeChanged ? 0 : samplesAccumulated
      if (prevCount >= config.targetSamples) {
        return outView
      }

      const nextCount = prevCount + 1
      uboScratch[0] = renderW
      uboScratch[1] = renderH
      uboScratch[2] = outW
      uboScratch[3] = outH
      uboScratch[4] = renderW / allocW
      uboScratch[5] = renderH / allocH
      uboScratch[6] = prevCount
      uboScratch[7] = 1 / nextCount
      device.queue.writeBuffer(ubo, 0, uboScratch)

      const binds = getBinds(input.color)
      const pass = encoder.beginComputePass(
        timing
          ? { label: 'photo-accum', timestampWrites: timing }
          : { label: 'photo-accum' },
      )
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, binds[readIdx])
      pass.dispatchWorkgroups((outW + 7) >> 3, (outH + 7) >> 3)
      pass.end()

      readIdx = readIdx === 0 ? 1 : 0
      samplesAccumulated = nextCount
      lastOutW = outW
      lastOutH = outH
      return outView
    },
    buildLookOptions(buffers = null, extra = {}) {
      return {
        ...extra,
        theme: extra.theme ?? config.theme,
        buffers: buffers ?? extra.buffers ?? null,
        dof: extra.dof ?? config.dof,
        exposureEv: extra.exposureEv ?? config.exposureEv,
        letterbox: extra.letterbox ?? config.letterbox,
        inkScale: extra.inkScale ?? config.inkScale,
        albedoPreserveBloom: extra.albedoPreserveBloom ?? true,
        // Frozen Cinema Photo Mode never smears with motion blur.
        motionBlur: 0,
        cameraCut: false,
      }
    },
    reset() {
      samplesAccumulated = 0
    },
    end() {
      active = false
      samplesAccumulated = 0
    },
    stats() {
      return {
        active,
        samplesAccumulated,
        targetSamples: config.targetSamples,
        progress: Math.min(1, samplesAccumulated / Math.max(1, config.targetSamples)),
        converged: samplesAccumulated >= config.targetSamples,
        reallocs,
        capacity: [capW, capH] as const,
        outputSize: [lastOutW, lastOutH] as const,
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      accumTex[0].destroy()
      accumTex[1].destroy()
      outTex.destroy()
      ubo.destroy()
      cachedSrc = null
      cachedBinds = null
    },
  }

  return self
}
