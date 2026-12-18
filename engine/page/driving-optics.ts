// High-speed driving & street-racing post-process Render Graph pass (#1567, via #1543 Render Graph):
//   - Two-pass quarter-res horizontal anamorphic headlight & taillight flare streaks using pooled
//     `rgba16float` Render Graph transients (`driving-anamorphic-extract` -> `driving-anamorphic-streak`),
//     gated to night/wet scenes so `#1407` SF daylight remains untouched while headlights cast crisp
//     cool-white/cyan streaks and taillights/brakes cast ruby-crimson horizontal flares.
//   - Subtle boost peripheral chromatic fringe (radial RGB edge dispersion outside 45% radius so the
//     center and tracked hero car stay 100% razor-sharp), respecting player comfort toggles (`off`/`low`/`high`
//     in Settings + `prefers-reduced-motion`).
//
// Idle overhead: when `isDrivingOpticsActive(input)` is false, `apply()` executes 0 Render Graph passes,
// 0 GPU buffer uploads, 0 JS heap allocations, returns the input `GlowSource` unchanged, and releases
// lazily allocated GPU output/transient targets after 60 consecutive idle frames.
// All WGSL helpers stay single-exit with zero dynamically-indexed local arrays for fast Metal/Dawn compilation.

import type { GlowSource } from './glow.ts'
import { speedOpticsScale, type SpeedOpticsLevel } from './hud-shell.ts'
import { createRenderGraph, RG_TRANSIENT_RGBA16F_USAGE, type RenderGraph, type RgTextureHandle } from './render-graph.ts'
import { createComputePipelineAsync, registerWarmDraw, warmupDispatch, warmupGroup, warmupTexture } from './pipeline-registry.ts'
import { fittedAllocationSize } from './target-fit.ts'

/** Consecutive idle frames before lazily allocated driving-optics GPU targets are released. */
export const DRIVING_OPTICS_IDLE_TRIM_FRAMES = 60

export interface DrivingOpticsInput {
  /** Night weight in `[0, 1]` (`0` = bright noon, `1` = dark night). */
  readonly night: number
  /** Rain / wet-road intensity in `[0, 1]`. */
  readonly rain: number
  /** Driven vehicle speed in km/h (`0` when on foot or stopped). */
  readonly speedKmh: number
  /** Nitrous / draft burst / launch boost intensity in `[0, 1]`. */
  readonly boost: number
  /** Comfort toggle for peripheral boost chromatic fringe (`off` / `low` / `high`). */
  readonly chromaticLevel: SpeedOpticsLevel
  /** Honours `prefers-reduced-motion` / Settings Reduced motion: disables chromatic fringe cleanly. */
  readonly reducedMotion: boolean
  /** Optional surfaceAux view (`surfaceAux.a >= 0.40` marks emissive lamps/optics) to sharpen night lamp extraction. */
  readonly surfaceAux?: GPUTextureView | null
  /** Optional explicit anamorphic intensity override (`0..1.5`); omit to auto-scale from `night` & `rain`. */
  readonly anamorphicOverride?: number
  /** True on Mobile / Low quality tiers: skips expensive flare stages when inactive and trims work. */
  readonly lowTier?: boolean
  /** Current linear exposure from `glow.ts` so flare thresholds track day/night exposure. */
  readonly exposure?: number
}

export interface DrivingOpticsStats {
  readonly active: boolean
  readonly lastPasses: number
  readonly lastAnamorphicPasses: number
  readonly lastTransients: number
  readonly lastAnamorphicGain: number
  readonly lastChromaticPx: number
}

export interface DrivingOpticsPass {
  readonly ready: boolean
  whenReady(): Promise<void>
  apply(encoder: GPUCommandEncoder, src: GlowSource, input: DrivingOpticsInput | null | undefined, exposureOverride?: number): GlowSource
  stats(): DrivingOpticsStats
  /** Destroys screen-sized optics output and transient pool targets immediately (#1733). */
  releaseTargets?(): void
  destroy(): void
}

const IDLE_STATS: DrivingOpticsStats = Object.freeze({
  active: false,
  lastPasses: 0,
  lastAnamorphicPasses: 0,
  lastTransients: 0,
  lastAnamorphicGain: 0,
  lastChromaticPx: 0,
})

const clamp01 = (x: number): number => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0)

/** Computes effective horizontal anamorphic headlight/taillight streak gain (`0` in bright dry SF daylight or when not driving). */
export function computeAnamorphicGain(input: DrivingOpticsInput | null | undefined): number {
  if (!input) return 0
  if (input.anamorphicOverride !== undefined) {
    return Number.isFinite(input.anamorphicOverride) ? Math.max(0, Math.min(1.5, input.anamorphicOverride)) : 0
  }
  const night = clamp01(input.night)
  const rain = clamp01(input.rain)
  const speed = Number.isFinite(input.speedKmh) ? Math.max(0, input.speedKmh) : 0
  // Strictly zero when stationary/on-foot (<= 15 km/h) or during bright dry daylight (#1407 calibration intact).
  if (speed <= 15) return 0
  const driveFactor = Math.min(1, (speed - 15) / 55)
  const nightTerm = Math.max(0, (night - 0.18) / 0.82)
  const wetNightTerm = rain * Math.max(0.25, night) * 0.45
  const speedBoost = speed > 60 ? 1 + Math.min(0.35, (speed - 60) / 360) : 1
  const raw = (nightTerm * 0.85 + wetNightTerm) * speedBoost * driveFactor
  if (input.lowTier) return raw > 0.25 ? Math.min(0.55, raw * 0.55) : 0
  return Math.min(1.15, raw)
}

/** Computes peripheral radial RGB chromatic fringe amplitude in pixels (`0` when comfort is `off` or `reducedMotion`). */
export function computeBoostChromaticPx(input: DrivingOpticsInput | null | undefined): number {
  if (!input) return 0
  const comfort = speedOpticsScale(input.chromaticLevel, input.reducedMotion)
  if (comfort <= 0) return 0
  const boost = clamp01(input.boost)
  const speed = Number.isFinite(input.speedKmh) ? Math.max(0, input.speedKmh) : 0
  // Subtle high-speed onset above 175 km/h plus clear nitrous/draft burst punch, capped gently for visual taste.
  const speedEnergy = speed > 175 ? Math.min(1, (speed - 175) / 115) * 0.38 : 0
  const energy = Math.min(1, boost * 0.92 + speedEnergy)
  if (energy <= 0.015) return 0
  return energy * 4.5 * comfort
}

/** Pure gate: returns `true` only when driving optics actually have visible work to do this frame. */
export function isDrivingOpticsActive(input: DrivingOpticsInput | null | undefined): boolean {
  if (!input) return false
  return computeAnamorphicGain(input) > 0.02 || computeBoostChromaticPx(input) > 0.05
}

const DRIVING_OPTICS_UBO_FLOATS = 16 // 4 vec4f = 64 bytes
const DRIVING_OPTICS_UBO_BYTES = DRIVING_OPTICS_UBO_FLOATS * 4

export const DRIVING_OPTICS_WGSL = /* wgsl */ `
struct DrivingU {
  // xy: srcSize (px), zw: quarterSize (px)
  sizes: vec4f,
  // x: anamorphicGain, y: chromaticPx, z: exposure, w: night
  optics: vec4f,
  // x: threshold, y: knee, z: streakSpreadPx, w: hasAnamorphic (0 or 1)
  flare: vec4f,
  // x: boostEnergy (0..1), y: speedNorm (0..1), z: rain (0..1), w: hasSurfAux (0 or 1)
  drive: vec4f,
}

@group(0) @binding(0) var<uniform> du: DrivingU;
@group(0) @binding(1) var srcTex: texture_2d<f32>;
@group(0) @binding(2) var flareTex: texture_2d<f32>;
@group(0) @binding(3) var surfAuxTex: texture_2d<f32>;
@group(0) @binding(4) var linearSamp: sampler;
@group(0) @binding(5) var outStorage: texture_storage_2d<rgba16float, write>;

fn cleanRgb(c: vec3f) -> vec3f {
  let lo = select(vec3f(0.0), c, c >= vec3f(0.0));
  return select(vec3f(65000.0), lo, lo <= vec3f(65000.0));
}

fn lumaRgb(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn softFlareKnee(c: vec3f, threshold: f32, knee: f32) -> vec3f {
  let peak = max(c.r, max(c.g, c.b));
  let soft = clamp(peak - threshold + knee, 0.0, 2.0 * knee);
  let rq = (soft * soft) / max(4.0 * knee, 1e-5);
  let contrib = max(rq, peak - threshold) / max(peak, 1e-5);
  return c * contrib;
}

// Pass 1 (quarter-res): extract super-bright headlights, crimson taillights, strobes & wet specular glints.
@compute @workgroup_size(8, 8)
fn cs_anamorphic_extract(@builtin(global_invocation_id) gid: vec3u) {
  let qSizeI = vec2i(du.sizes.zw);
  let qpx = vec2i(gid.xy);
  if (qpx.x >= qSizeI.x || qpx.y >= qSizeI.y) { return; }

  let srcSizeI = vec2i(du.sizes.xy);
  let srcMax = max(srcSizeI - vec2i(1, 1), vec2i(0, 0));
  let basePx = qpx * 4;
  let exposure = max(du.optics.z, 0.05);
  let threshold = du.flare.x;
  let knee = du.flare.y;
  let auxDims = vec2f(textureDimensions(surfAuxTex));
  let auxMax = max(vec2i(auxDims) - vec2i(1, 1), vec2i(0, 0));

  // Smooth 4x2 horizontal-widened bilinear downsample so pinpoint headlights pre-smooth to >2 quarter-res texels (zero comb beads in streak pass).
  let srcTexDims = vec2f(textureDimensions(srcTex));
  let invSrc = 1.0 / max(srcTexDims, vec2f(1.0));
  let srcMin = 0.5 * invSrc;
  let srcMaxUv = (max(du.sizes.xy, vec2f(1.0)) - 0.5) * invSrc;
  var sum = vec3f(0.0);
  var wSum = 0.0;
  for (var oy = 0; oy < 2; oy++) {
    for (var ox = 0; ox < 4; ox++) {
      let hx = (f32(ox) - 1.5) * 2.2;
      let spx = clamp(basePx + vec2i(i32(round(2.0 + hx)), oy * 2 + 1), vec2i(0), srcMax);
      let suv = clamp((vec2f(basePx) + vec2f(2.0 + hx, f32(oy) * 2.0 + 1.0)) * invSrc, srcMin, srcMaxUv);
      let raw = cleanRgb(textureSampleLevel(srcTex, linearSamp, suv, 0.0).rgb);
      let exposed = min(raw * exposure, vec3f(24.0));
      var thr = threshold;
      if (du.drive.w > 0.5) {
        let uv = (vec2f(spx) + 0.5) / max(du.sizes.xy, vec2f(1.0));
        let apx = clamp(vec2i(floor(uv * auxDims)), vec2i(0), auxMax);
        let auxA = textureLoad(surfAuxTex, apx, 0).a;
        // High-energy vehicle lamps/streetlights (auxA >= 0.72) flare cleanly while lit building windows (<= 0.62) stay crisp.
        thr = mix(threshold, threshold * 0.38, smoothstep(0.70, 0.84, auxA));
      }
      let ext = softFlareKnee(exposed, thr, knee);
      // Preserve vivid red taillights & warm lamps while giving white/ice headlights a subtle cinema cyan-blue anamorphic tint.
      let redDom = clamp((ext.r - max(ext.g, ext.b)) / max(ext.r, 1e-4), 0.0, 1.0);
      let cyanTint = vec3f(0.66, 0.90, 1.38);
      let crimsonTint = vec3f(1.35, 0.36, 0.24);
      let tint = mix(mix(vec3f(1.0), cyanTint, 0.44), crimsonTint, redDom * 0.78);
      let tinted = (ext * tint) / max(exposure, 0.05);
      let hWeight = select(0.32, 0.18, ox == 0 || ox == 3);
      let w = hWeight / (1.0 + lumaRgb(ext) * 0.14);
      sum += tinted * w;
      wSum += w;
    }
  }
  textureStore(outStorage, qpx, vec4f(cleanRgb(sum / max(wSum, 1e-4)), 1.0));
}

// Pass 2 (quarter-res): wide horizontal separable exponential streak blur for authentic cinema anamorphic flares.
@compute @workgroup_size(8, 8)
fn cs_anamorphic_streak(@builtin(global_invocation_id) gid: vec3u) {
  let qSizeI = vec2i(du.sizes.zw);
  let qpx = vec2i(gid.xy);
  if (qpx.x >= qSizeI.x || qpx.y >= qSizeI.y) { return; }

  let qMax = max(qSizeI - vec2i(1, 1), vec2i(0, 0));
  let texDims = vec2f(textureDimensions(flareTex));
  let invTex = 1.0 / max(texDims, vec2f(1.0));
  let uvMin = 0.5 * invTex;
  let uvMax = (vec2f(qSizeI) - 0.5) * invTex;
  let centerUv = (vec2f(qpx) + 0.5) * invTex;

  let spread = max(du.flare.z, 2.0);
  var accum = cleanRgb(textureLoad(flareTex, clamp(qpx, vec2i(0), qMax), 0).rgb) * 0.20;

  // Smooth 16-tap Nyquist-overlapping horizontal exponential streak with feathered outer taper (zero comb/bead artifacts).
  const TAPS = 16;
  for (var i = 1; i <= TAPS; i++) {
    let fi = f32(i) / f32(TAPS);
    let stepPx = fi * spread;
    let dx = stepPx * invTex.x;
    let taper = 1.0 - smoothstep(0.62, 1.0, fi);
    let w = (exp(-fi * 3.2) * 0.14 + exp(-fi * 1.4) * 0.042) * taper;
    let uvR = clamp(centerUv + vec2f(dx, 0.0), uvMin, uvMax);
    let uvL = clamp(centerUv - vec2f(dx, 0.0), uvMin, uvMax);
    let cR = cleanRgb(textureSampleLevel(flareTex, linearSamp, uvR, 0.0).rgb);
    let cL = cleanRgb(textureSampleLevel(flareTex, linearSamp, uvL, 0.0).rgb);
    accum += (cR + cL) * w;
  }

  textureStore(outStorage, qpx, vec4f(cleanRgb(accum), 1.0));
}

// Pass 3 (full-res): composite subtle boost peripheral chromatic fringe + horizontal anamorphic flares in linear HDR.
@compute @workgroup_size(8, 8)
fn cs_driving_composite(@builtin(global_invocation_id) gid: vec3u) {
  let srcSizeI = vec2i(du.sizes.xy);
  let px = vec2i(gid.xy);
  if (px.x >= srcSizeI.x || px.y >= srcSizeI.y) { return; }

  let srcSizeF = max(du.sizes.xy, vec2f(1.0));
  let srcTexDims = vec2f(textureDimensions(srcTex));
  let invSrcTex = 1.0 / max(srcTexDims, vec2f(1.0));
  let srcUvMin = 0.5 * invSrcTex;
  let srcUvMax = (srcSizeF - 0.5) * invSrcTex;

  let normUv = (vec2f(px) + 0.5) / srcSizeF;
  let centered = normUv * 2.0 - 1.0;
  let rNorm = length(centered);

  var col = cleanRgb(textureLoad(srcTex, px, 0).rgb);

  // 1. Subtle boost peripheral chromatic fringe: strictly zero inside rNorm <= 0.45 so the car & center stay razor-sharp.
  let chromaPx = du.optics.y;
  if (chromaPx > 0.04 && rNorm > 0.45) {
    let edge = smoothstep(0.45, 1.0, rNorm);
    let shiftPx = chromaPx * edge * edge;
    let dir = centered / max(rNorm, 1e-4);
    let uvBase = (vec2f(px) + 0.5) * invSrcTex;
    let uvOff = dir * shiftPx * invSrcTex;
    let rSample = cleanRgb(textureSampleLevel(srcTex, linearSamp, clamp(uvBase + uvOff, srcUvMin, srcUvMax), 0.0).rgb).r;
    let bSample = cleanRgb(textureSampleLevel(srcTex, linearSamp, clamp(uvBase - uvOff, srcUvMin, srcUvMax), 0.0).rgb).b;
    col = vec3f(rSample, col.g, bSample);
  }

  // 2. Horizontal anamorphic headlight/taillight streaks (quarter-res bilinear sample, linear HDR additive).
  if (du.flare.w > 0.5 && du.optics.x > 0.01) {
    let qSizeF = max(du.sizes.zw, vec2f(1.0));
    let flareDims = vec2f(textureDimensions(flareTex));
    let invFlare = 1.0 / max(flareDims, vec2f(1.0));
    let fUvMin = 0.5 * invFlare;
    let fUvMax = (qSizeF - 0.5) * invFlare;
    let fUv = clamp(normUv * (qSizeF * invFlare), fUvMin, fUvMax);
    // Gentle 3-tap vertical feathering turns quarter-res streaks into silky cinema lens blades.
    let s0 = cleanRgb(textureSampleLevel(flareTex, linearSamp, fUv, 0.0).rgb);
    let sUp = cleanRgb(textureSampleLevel(flareTex, linearSamp, clamp(fUv - vec2f(0.0, invFlare.y * 0.65), fUvMin, fUvMax), 0.0).rgb);
    let sDn = cleanRgb(textureSampleLevel(flareTex, linearSamp, clamp(fUv + vec2f(0.0, invFlare.y * 0.65), fUvMin, fUvMax), 0.0).rgb);
    let streak = s0 * 0.56 + (sUp + sDn) * 0.22;
    // Gentle soft shoulder so stacked headlights never blow out to solid white bands.
    let tonedStreak = streak / (1.0 + lumaRgb(streak) * 0.22);
    col += tonedStreak * (du.optics.x * 0.30);
  }

  textureStore(outStorage, px, vec4f(cleanRgb(col), 1.0));
}
`

export function createDrivingOptics(device: GPUDevice): DrivingOpticsPass {
  const mod = device.createShaderModule({ label: 'driving-optics-wgsl', code: DRIVING_OPTICS_WGSL })
  const bgl = device.createBindGroupLayout({
    label: 'driving-optics-bgl',
    entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba16float' } },
    ],
  })
  const pipeLayout = device.createPipelineLayout({ label: 'driving-optics-pl', bindGroupLayouts: [bgl] })
  let destroyed = false
  let extractPipe: GPUComputePipeline | null = null
  let streakPipe: GPUComputePipeline | null = null
  let compositePipe: GPUComputePipeline | null = null
  let pipesReady = false
  let pipesFailed = false
  // Compile all three compute pipelines asynchronously so first high-speed/night optics activation never stalls WebKit (#1594).
  const readyPromise: Promise<void> = Promise.all([
    createComputePipelineAsync(device, {
      label: 'driving-anamorphic-extract',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_anamorphic_extract' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'driving-anamorphic-streak',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_anamorphic_streak' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
    createComputePipelineAsync(device, {
      label: 'driving-optics-composite',
      layout: pipeLayout,
      compute: { module: mod, entryPoint: 'cs_driving_composite' },
    }, { warmPhase: 'first5m', minTier: 'med' }),
  ]).then(
    ([ex, st, cm]) => {
      if (destroyed) return
      extractPipe = ex
      streakPipe = st
      compositePipe = cm
      pipesReady = true
    },
    (err: unknown) => {
      pipesFailed = true
      console.warn('driving-optics async pipeline compile failed:', err)
    },
  )

  const ubo = device.createBuffer({
    label: 'driving-optics-ubo',
    size: DRIVING_OPTICS_UBO_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  })
  const uboScratch = new Float32Array(DRIVING_OPTICS_UBO_FLOATS)
  const linearSamp = device.createSampler({
    label: 'driving-optics-linear',
    magFilter: 'linear',
    minFilter: 'linear',
    addressModeU: 'clamp-to-edge',
    addressModeV: 'clamp-to-edge',
  })

  const dummyTex = device.createTexture({
    label: 'driving-optics-dummy',
    size: [1, 1],
    format: 'rgba16float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  })
  device.queue.writeTexture({ texture: dummyTex }, new Uint16Array([0, 0, 0, 0x3c00]), { bytesPerRow: 8 }, [1, 1])
  const dummyView = dummyTex.createView()

  const graph: RenderGraph = createRenderGraph(device)

  let capW = 0
  let capH = 0
  let outTex: GPUTexture | null = null
  let outView: GPUTextureView | null = null
  let idleFrames = 0

  const outSizeScratch: [number, number] = [1, 1]
  const outAllocScratch: [number, number] = [1, 1]
  const outSourceScratch: {
    texture: GPUTexture
    color: GPUTextureView
    size: [number, number]
    allocSize: [number, number]
    bloomSize?: readonly [number, number]
    bloomAllocSize?: readonly [number, number]
  } = {
    texture: dummyTex,
    color: dummyView,
    size: outSizeScratch,
    allocSize: outAllocScratch,
  }

  const statsScratch = {
    active: false,
    lastPasses: 0,
    lastAnamorphicPasses: 0,
    lastTransients: 0,
    lastAnamorphicGain: 0,
    lastChromaticPx: 0,
  }
  let lastStats: DrivingOpticsStats = IDLE_STATS

  // Zero-GC bind-group caches keyed by resolved GPUTextureView references (invalidated on resize / idle trim).
  let extBg: GPUBindGroup | null = null
  let extSrcV: GPUTextureView | null = null, extAuxV: GPUTextureView | null = null, extOutV: GPUTextureView | null = null
  let strBg: GPUBindGroup | null = null
  let strSrcV: GPUTextureView | null = null, strInV: GPUTextureView | null = null, strAuxV: GPUTextureView | null = null, strOutV: GPUTextureView | null = null
  let cmpBg: GPUBindGroup | null = null
  let cmpSrcV: GPUTextureView | null = null, cmpFlrV: GPUTextureView | null = null, cmpAuxV: GPUTextureView | null = null, cmpOutV: GPUTextureView | null = null

  const clearBindGroupCaches = () => {
    extBg = null; extSrcV = null; extAuxV = null; extOutV = null
    strBg = null; strSrcV = null; strInV = null; strAuxV = null; strOutV = null
    cmpBg = null; cmpSrcV = null; cmpFlrV = null; cmpAuxV = null; cmpOutV = null
  }

  const ensureOutTarget = (w: number, h: number) => {
    if (outTex && w <= capW && h <= capH) return
    outTex?.destroy()
    clearBindGroupCaches()
    const { size } = fittedAllocationSize([capW, capH], [w, h])
    capW = size[0]
    capH = size[1]
    outTex = device.createTexture({
      label: 'driving-optics-out',
      size: [capW, capH],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    outView = outTex.createView()
  }

  const releaseIdleTargets = () => {
    if (outTex) {
      outTex.destroy()
      outTex = null
      outView = null
      capW = 0
      capH = 0
    }
    clearBindGroupCaches()
    graph.trim(0)
  }

  registerWarmDraw(device, 'drivingOptics', (ctx) => {
    if (destroyed || !extractPipe || !streakPipe || !compositePipe) return false
    const out = warmupTexture(ctx, { label: 'warmup-driving-optics-out', size: [8, 8], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING }).createView()
    const group = warmupGroup(ctx, bgl, { buffer: ubo }, dummyView, dummyView, dummyView, linearSamp, out)
    for (const pipe of [extractPipe, streakPipe, compositePipe]) warmupDispatch(ctx, pipe, group)
    return true
  })

  return {
    get ready() { return pipesReady && !destroyed && !pipesFailed },
    whenReady() { return readyPromise },
    apply(encoder, src, input, exposureOverride) {
      if (destroyed || !isDrivingOpticsActive(input)) {
        lastStats = IDLE_STATS
        if (!destroyed) {
          idleFrames++
          if (idleFrames >= DRIVING_OPTICS_IDLE_TRIM_FRAMES) {
            releaseIdleTargets()
            idleFrames = 0
          }
        }
        return src
      }
      if (!pipesReady || pipesFailed || !extractPipe || !streakPipe || !compositePipe) {
        lastStats = IDLE_STATS
        return src
      }
      idleFrames = 0
      const cfg = input!
      const srcW = Math.max(1, src.size[0])
      const srcH = Math.max(1, src.size[1])
      const srcAlloc = src.allocSize ?? src.size
      ensureOutTarget(Math.max(srcW, srcAlloc[0]), Math.max(srcH, srcAlloc[1]))

      const anamorphicGain = computeAnamorphicGain(cfg)
      const chromaticPx = computeBoostChromaticPx(cfg)
      const wantAnamorphic = anamorphicGain > 0.02
      const qW = Math.max(1, Math.ceil(srcW / 4))
      const qH = Math.max(1, Math.ceil(srcH / 4))
      const exposure = Number.isFinite(exposureOverride) ? exposureOverride! : (cfg.exposure ?? 1.0)
      const night = clamp01(cfg.night)
      const rain = clamp01(cfg.rain)
      const speedNorm = Math.min(1, Math.max(0, cfg.speedKmh) / 260)
      const boost = clamp01(cfg.boost)
      const surfAuxView = cfg.surfaceAux ?? dummyView

      // High non-emissive threshold rejects lit building windows & walls; bright lamps (auxA >= 0.72) lower it to ~1.7.
      const threshold = 4.65 - night * 0.55 - rain * 0.20
      const knee = 0.65
      const streakSpreadPx = Math.min(26, Math.max(10, qW * (0.075 + 0.02 * night)))

      uboScratch[0] = srcW; uboScratch[1] = srcH; uboScratch[2] = qW; uboScratch[3] = qH
      uboScratch[4] = anamorphicGain; uboScratch[5] = chromaticPx; uboScratch[6] = exposure; uboScratch[7] = night
      uboScratch[8] = threshold; uboScratch[9] = knee; uboScratch[10] = streakSpreadPx; uboScratch[11] = wantAnamorphic ? 1 : 0
      uboScratch[12] = boost; uboScratch[13] = speedNorm; uboScratch[14] = rain; uboScratch[15] = cfg.surfaceAux ? 1 : 0
      device.queue.writeBuffer(ubo, 0, uboScratch)

      graph.beginFrame()
      const srcHnd = graph.importTexture('driving-src', src.texture, src.color, 'rgba16float')
      const outHnd = graph.importTexture('driving-out', outTex, outView!, 'rgba16float')

      let streakHnd: RgTextureHandle | null = null
      if (wantAnamorphic) {
        const extHnd = graph.createTransient({
          label: 'driving-anamorphic-ext',
          size: [qW, qH],
          format: 'rgba16float',
          usage: RG_TRANSIENT_RGBA16F_USAGE,
        })
        streakHnd = graph.createTransient({
          label: 'driving-anamorphic-streak',
          size: [qW, qH],
          format: 'rgba16float',
          usage: RG_TRANSIENT_RGBA16F_USAGE,
        })
        graph.addPass({
          name: 'driving-anamorphic-extract',
          kind: 'compute',
          reads: [srcHnd],
          writes: [extHnd],
          execute: ({ encoder: enc, resolveView }) => {
            const dstView = resolveView(extHnd)
            if (!extBg || extSrcV !== src.color || extAuxV !== surfAuxView || extOutV !== dstView) {
              extSrcV = src.color; extAuxV = surfAuxView; extOutV = dstView
              extBg = device.createBindGroup({
                layout: bgl,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: src.color },
                  { binding: 2, resource: dummyView },
                  { binding: 3, resource: surfAuxView },
                  { binding: 4, resource: linearSamp },
                  { binding: 5, resource: dstView },
                ],
              })
            }
            const p = enc.beginComputePass({ label: 'driving-anamorphic-extract' })
            p.setPipeline(extractPipe!)
            p.setBindGroup(0, extBg)
            p.dispatchWorkgroups((qW + 7) >> 3, (qH + 7) >> 3)
            p.end()
          },
        })
        const sHnd = streakHnd
        graph.addPass({
          name: 'driving-anamorphic-streak',
          kind: 'compute',
          reads: [extHnd],
          writes: [sHnd],
          execute: ({ encoder: enc, resolveView }) => {
            const inView = resolveView(extHnd)
            const dstView = resolveView(sHnd)
            if (!strBg || strSrcV !== src.color || strInV !== inView || strAuxV !== surfAuxView || strOutV !== dstView) {
              strSrcV = src.color; strInV = inView; strAuxV = surfAuxView; strOutV = dstView
              strBg = device.createBindGroup({
                layout: bgl,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: src.color },
                  { binding: 2, resource: inView },
                  { binding: 3, resource: surfAuxView },
                  { binding: 4, resource: linearSamp },
                  { binding: 5, resource: dstView },
                ],
              })
            }
            const p = enc.beginComputePass({ label: 'driving-anamorphic-streak' })
            p.setPipeline(streakPipe!)
            p.setBindGroup(0, strBg)
            p.dispatchWorkgroups((qW + 7) >> 3, (qH + 7) >> 3)
            p.end()
          },
        })
      }

      const compReads: RgTextureHandle[] = streakHnd !== null ? [srcHnd, streakHnd] : [srcHnd]
      graph.addPass({
        name: 'driving-optics-composite',
        kind: 'compute',
        reads: compReads,
        writes: [outHnd],
        sideEffect: true,
        execute: ({ encoder: enc, resolveView }) => {
          const flareView = streakHnd !== null ? resolveView(streakHnd) : dummyView
          if (!cmpBg || cmpSrcV !== src.color || cmpFlrV !== flareView || cmpAuxV !== surfAuxView || cmpOutV !== outView) {
            cmpSrcV = src.color; cmpFlrV = flareView; cmpAuxV = surfAuxView; cmpOutV = outView
            cmpBg = device.createBindGroup({
              layout: bgl,
              entries: [
                { binding: 0, resource: { buffer: ubo } },
                { binding: 1, resource: src.color },
                { binding: 2, resource: flareView },
                { binding: 3, resource: surfAuxView },
                { binding: 4, resource: linearSamp },
                { binding: 5, resource: outView! },
              ],
            })
          }
          const p = enc.beginComputePass({ label: 'driving-optics-composite' })
          p.setPipeline(compositePipe!)
          p.setBindGroup(0, cmpBg)
          p.dispatchWorkgroups((srcW + 7) >> 3, (srcH + 7) >> 3)
          p.end()
        },
      })

      const rgStats = graph.execute(encoder)
      graph.trim(DRIVING_OPTICS_IDLE_TRIM_FRAMES)

      statsScratch.active = true
      statsScratch.lastPasses = rgStats.compiledPassCount
      statsScratch.lastAnamorphicPasses = wantAnamorphic ? 2 : 0
      statsScratch.lastTransients = rgStats.physicalCount
      statsScratch.lastAnamorphicGain = anamorphicGain
      statsScratch.lastChromaticPx = chromaticPx
      lastStats = statsScratch

      outSourceScratch.texture = outTex!
      outSourceScratch.color = outView!
      outSizeScratch[0] = srcW; outSizeScratch[1] = srcH
      outAllocScratch[0] = capW; outAllocScratch[1] = capH
      outSourceScratch.bloomSize = src.bloomSize
      outSourceScratch.bloomAllocSize = src.bloomAllocSize
      return outSourceScratch
    },
    stats() {
      return lastStats
    },
    releaseTargets() {
      if (destroyed) return
      releaseIdleTargets()
      graph.releaseAll()
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearBindGroupCaches()
      outTex?.destroy()
      outTex = null
      outView = null
      dummyTex.destroy()
      ubo.destroy()
      graph.destroy()
      lastStats = IDLE_STATS
    },
  }
}
