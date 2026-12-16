// Pure TAA/TSR timing, jitter, and upscale preset constants shared by main.ts, photo.ts, gi.ts, restir.ts, and froxel-fog.ts
// without pulling taa.ts's WGSL shaders and WebGPU pipelines into the initial boot bundle.

/** Default 16-sample Halton(2, 3) cycle length (backward-compatible with `haltonJitter`). */
export const HALTON_COUNT = 16
/** Maximum adaptive Halton(2, 3) phase count for aggressive upscaling ratios (FSR 2/3 formula). */
export const MAX_HALTON_COUNT = 64

/** The frame rate the engine's per-frame history constants were tuned at (Hz). */
export const TEMPORAL_REF_HZ = 60
/** The shortest frame a history blend believes (s): above 240 Hz the blend stops shrinking. */
export const TEMPORAL_DT_MIN = 1 / 240
/** The longest frame a history blend believes (s): a hitch or a hidden tab must not wipe history in one frame. */
export const TEMPORAL_DT_MAX = 1 / 15

/** A frame time clamped to `[TEMPORAL_DT_MIN, TEMPORAL_DT_MAX]`; anything not finite and positive counts as 60 Hz. */
export function clampFrameDt(dt: number): number {
  if (!(dt > 0) || !Number.isFinite(dt)) return 1 / TEMPORAL_REF_HZ
  return Math.min(TEMPORAL_DT_MAX, Math.max(TEMPORAL_DT_MIN, dt))
}

/** How many 60 Hz frames this frame stands for (`dt * 60`, clamped): the exponent the shaders raise keep-factors to. */
export function frameRatio(dt: number): number {
  return clampFrameDt(dt) * TEMPORAL_REF_HZ
}

/** The time constant (s) of a blend that takes `alpha60` of the new value each 60 Hz frame. */
export function blendTau(alpha60: number): number {
  const a = Math.min(1, Math.max(0, alpha60))
  if (a >= 1) return 0
  if (a <= 0) return Infinity
  return -1 / (TEMPORAL_REF_HZ * Math.log(1 - a))
}

/** `1 - exp(-dt / tau)` for the `tau` that gives `alpha60` at 60 Hz: the new-value weight for a frame of `dt` seconds. */
export function dtBlendAlpha(alpha60: number, dt: number): number {
  const a = Math.min(1, Math.max(0, alpha60))
  if (a >= 1 || a <= 0) return a
  return 1 - Math.pow(1 - a, frameRatio(dt))
}

/** A cap of `n60` accumulated frames at 60 Hz as the same wall-clock window at this frame time (`1 / alpha`). */
export function dtSampleCap(n60: number, dt: number): number {
  return n60 <= 1 ? 1 : 1 / dtBlendAlpha(1 / n60, dt)
}

/**
 * WGSL twins of `dtBlendAlpha` / `dtSampleCap` for shaders whose uniforms carry `ratio = frameRatio(dt)`. A keep-factor
 * `k60` (the share of history kept per 60 Hz frame) becomes `pow(k60, ratio)`.
 */
export const DT_BLEND_WGSL = /* wgsl */ `
fn dtKeep(k60: f32, ratio: f32) -> f32 {
  return pow(clamp(k60, 1e-6, 1.0), ratio);
}
fn dtAlpha(a60: f32, ratio: f32) -> f32 {
  return 1.0 - dtKeep(1.0 - a60, ratio);
}
fn dtCap(n60: f32, ratio: f32) -> f32 {
  return 1.0 / max(dtAlpha(1.0 / max(n60, 1.0), ratio), 1e-3);
}
`

export type UpscaleMode = 'tsr' | 'easu' | 'off'
export type UpscalePreset = 'auto' | 'native' | 'quality' | 'balanced' | 'performance' | 'ultra'

export interface UpscalePresetSpec {
  readonly id: UpscalePreset
  readonly label: string
  readonly shortLabel: string
  readonly auto: boolean
  readonly scale: number | null
}

/** Industry-standard super-resolution quality tiers (matching FSR / DLSS / MetalFX scale factors). */
export const UPSCALE_PRESETS: readonly UpscalePresetSpec[] = [
  { id: 'auto', label: 'Dynamic', shortLabel: 'Auto', auto: true, scale: null },
  { id: 'native', label: 'Native AA', shortLabel: 'Native', auto: false, scale: 1.0 },
  { id: 'quality', label: 'Quality (67%)', shortLabel: 'Quality', auto: false, scale: 0.67 },
  { id: 'balanced', label: 'Balanced (59%)', shortLabel: 'Balanced', auto: false, scale: 0.59 },
  { id: 'performance', label: 'Performance (50%)', shortLabel: 'Perf', auto: false, scale: 0.5 },
  { id: 'ultra', label: 'Ultra Perf (35%)', shortLabel: 'Ultra', auto: false, scale: 0.35 },
] as const

export const UPSCALE_MODES: readonly UpscaleMode[] = ['tsr', 'easu', 'off'] as const

function halton(index: number, base: number): number {
  let factor = 1
  let result = 0
  let i = index
  while (i > 0) {
    factor /= base
    result += factor * (i % base)
    i = Math.floor(i / base)
  }
  return result
}

const HALTON_64: readonly (readonly [number, number])[] = Array.from({ length: MAX_HALTON_COUNT }, (_, i) => [
  halton(i + 1, 2) - 0.5,
  halton(i + 1, 3) - 0.5,
] as const)

/**
 * FSR 2/3 scale-adaptive jitter phase count: `clamp(ceil(8 * (outputWidth / renderWidth)^2), 8, 64)`.
 * Ensures native 1.0x converges in 8 frames while 0.5x/0.35x upscaling fills every output sub-pixel.
 */
export function jitterPhaseCount(renderWidth: number, outputWidth: number): number {
  const ratio = Math.max(1, outputWidth) / Math.max(1, renderWidth)
  return Math.max(8, Math.min(MAX_HALTON_COUNT, Math.ceil(8 * ratio * ratio)))
}

/**
 * Returns the 16-sample Halton(2, 3) pixel jitter centered in `[-0.5, 0.5]` render-resolution pixels.
 * Zero-GC: returns a pre-allocated tuple.
 *
 * Sign convention: render pixel `(ix, iy)` samples the scene at `(ix + 0.5 + jx, iy + 0.5 + jy)`.
 */
export function haltonJitter(
  frameIndex: number,
  _renderWidth = 1,
  _renderHeight = 1,
): readonly [number, number] {
  return HALTON_64[(frameIndex | 0) & 15]
}

// Consecutive base-3 offsets often advance by 1/3. A 2/3-scale vertical pan can then
// sample the same part of a wire for most of the cycle. Swap the middle two phases in
// each quartet. Use a fixed permutation so changing the period can't repeat a point.
const TEMPORAL_JITTER = HALTON_64.map((_, i) => HALTON_64[(i & ~3) | ((i & 1) << 1) | ((i & 2) >> 1)])

/** Scale-adaptive temporal jitter. Photo accumulation uses the original, ordered sequence. */
export function upscaleJitter(
  frameIndex: number,
  renderWidth: number,
  outputWidth: number,
): readonly [number, number] {
  const count = jitterPhaseCount(renderWidth, outputWidth)
  const idx = (((frameIndex | 0) % count) + count) % count
  return TEMPORAL_JITTER[idx]
}

/**
 * One phase cursor per rendered view. Changing the period of frameNumber % period can repeat
 * the previous sample or skip half a cycle. Finish the current run of Halton points up to the
 * new limit, then wrap to zero. A cut starts a new sequence. Photo sampling stays stateless.
 */
export function createUpscaleJitter() {
  let next = 0
  return (renderWidth: number, outputWidth: number, reset: boolean): readonly [number, number] => {
    if (reset || next >= jitterPhaseCount(renderWidth, outputWidth)) next = 0
    return TEMPORAL_JITTER[next++]
  }
}

/**
 * 64-sample Halton(2, 3) pixel jitter in `[-0.5, 0.5]` render-resolution pixels (used by Cinema Photo Mode).
 * Zero-GC: returns a pre-allocated tuple from `HALTON_64`.
 */
export function halton64Jitter(sampleIndex: number): readonly [number, number] {
  const idx = (((sampleIndex | 0) % MAX_HALTON_COUNT) + MAX_HALTON_COUNT) % MAX_HALTON_COUNT
  return HALTON_64[idx]
}

/**
 * 64-sample Halton(2, 3) NDC jitter `[+2*jx/w, -2*jy/h]` for Cinema Photo Mode supersampling.
 */
export function halton64JitterNdc(
  sampleIndex: number,
  renderWidth: number,
  renderHeight: number,
): readonly [number, number] {
  const [jx, jy] = halton64Jitter(sampleIndex)
  const w = Math.max(1, renderWidth)
  const h = Math.max(1, renderHeight)
  return [(2 * jx) / w, (-2 * jy) / h]
}

/**
 * Converts the frame's Halton(2, 3) pixel jitter into WebGPU clip/NDC offset `[+2*jx/w, -2*jy/h]`.
 * Raymarchers add this offset to the primary ray NDC; rasterizers subtract it from clip XY
 * (`clip.xy -= ndcJitter * clip.w`) so pixel centers sample the same continuous scene point.
 */
export function haltonJitterNdc(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
): readonly [number, number] {
  const [jx, jy] = HALTON_64[(frameIndex | 0) & 15]
  const w = Math.max(1, renderWidth)
  const h = Math.max(1, renderHeight)
  return [(2 * jx) / w, (-2 * jy) / h]
}

export function upscaleJitterNdc(
  frameIndex: number,
  renderWidth: number,
  renderHeight: number,
  outputWidth: number,
): readonly [number, number] {
  const [jx, jy] = upscaleJitter(frameIndex, renderWidth, outputWidth)
  const w = Math.max(1, renderWidth)
  const h = Math.max(1, renderHeight)
  return [(2 * jx) / w, (-2 * jy) / h]
}

/** Max pixel-jitter magnitude (render-resolution pixels) treated as unjittered for 1:1 demodulation. */
const UNJITTERED_TOLERANCE_PX = 1e-4

export interface NativeDemodParams {
  readonly depthHistory: boolean
  readonly hasSurfAux: boolean
  readonly hasVis: boolean
  readonly mode: UpscaleMode
  /** Active rendered width in pixels. */
  readonly renderW: number
  /** Active rendered height in pixels. */
  readonly renderH: number
  /** Target output width in pixels. */
  readonly outW: number
  /** Target output height in pixels. */
  readonly outH: number
  /** Frame pixel jitter `[jx, jy]` in render-resolution pixels (`[-0.5, 0.5]`, not NDC jitter). */
  readonly jitter: readonly [number, number]
  readonly disableDemod?: boolean
}

/**
 * Single owner of whether 1:1 irradiance demodulation (`demodMode`) runs for a frame (#1129).
 *
 * Remodulation (`cs_sharpen` `loadFinal`) multiplies temporally accumulated irradiance by this
 * frame's single-sample `surfaceAuxTex[px]` gated on `isMarchedDepth(depth[px], vis1[px])`.
 * When camera jitter is active (every live TSR frame), albedo and depth boundaries shift across
 * Halton phases and bypass temporal anti-aliasing completely, causing intense frame-to-frame
 * edge dithering on checkered floors and brick mortar. Only unjittered 1:1 resolves
 * (`|jitter| <= UNJITTERED_TOLERANCE_PX` in render-resolution pixels) demodulate.
 */
export function usesNativeDemod(opts: NativeDemodParams): boolean {
  if (!opts.depthHistory || !opts.hasSurfAux || !opts.hasVis || opts.mode !== 'tsr') return false
  if (opts.renderW !== opts.outW || opts.renderH !== opts.outH || opts.disableDemod) return false
  return Math.abs(opts.jitter[0]) <= UNJITTERED_TOLERANCE_PX && Math.abs(opts.jitter[1]) <= UNJITTERED_TOLERANCE_PX
}
