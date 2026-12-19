// Hardware-, display-, and runtime-aware graphics auto-detector (#704, #811 follow-up).
//
// Strictly erasable TypeScript with zero DOM or WebGPU globals so Node tests import it directly
// (`engine/test/auto-detect.mjs`). Separates three orthogonal axes:
//   1. Memory ceiling (`MemoryTier`: `'constrained' | 'standard' | 'large'`) — protects the 2048 MB
//      iOS/iPadOS WebKit `WebContent` jetsam wall and low-RAM devices without conflating screen size
//      with GPU speed or disabling mouse/trackpad input (`isTouchOnlyInput` stays separate).
//   2. Render quality (`QualityTier`: `'min' | 'med' | 'high' | 'ultra'`) — predicted analytically
//      from measured GPU rates (`marchMpMs`, `bwMpMs`, cached locally per hardware fingerprint) and
//      actual backing canvas pixel count + display refresh target.
//   3. Closed-loop runtime settling (`createAutoSettler`) — session-only GPU-bound downshift fed
//      from `res-governor.ts` (`scale`, `floor`, `shed`, `lateShare`, `gpuMs`, `workCpuMs`) that
//      catches thermal throttling or heavy downtown scenes without poisoning the 30-day cache.
import {
  DESKTOP_MED_MAX_CANVAS_PIXELS,
  LOCK_ROUNDING,
  PHONE_MAX_CANVAS_PIXELS,
  PHONE_MED_MAX_CANVAS_PIXELS,
  refreshesPerFrame,
  type BudgetTier,
} from './perf-mode.ts'

export type MemoryTier = 'constrained' | 'standard' | 'large'
export type AutoQualityTier = 'min' | 'med' | 'high' | 'ultra'

/**
 * Runtime graphics settings that may auto-adjust live during active gameplay with zero stutter,
 * zero shader/pipeline recompiles, zero render-target reallocations, and zero UI popups (#1273).
 */
export const ZERO_STUTTER_LIVE_KNOBS = ['renderScale', 'qualitySteps', 'frameRateLock'] as const
export type ZeroStutterLiveKnob = (typeof ZERO_STUTTER_LIVE_KNOBS)[number]

/**
 * Graphics settings that trigger pipeline/shader recompiles, render-target reallocations, or canvas
 * backing-store resizes and therefore MUST NEVER auto-adjust during active gameplay (#1273).
 */
export const STUTTER_INDUCING_SETTINGS = [
  'qualityTier',
  'fastShade',
  'autotile',
  'gtao',
  'volClouds',
  'froxelFog',
  'dynShadows',
  'gi',
  'restir',
  'upscaleMode',
  'envProbeSize',
  'maxCanvasPixels',
] as const
export type StutterInducingSetting = (typeof STUTTER_INDUCING_SETTINGS)[number]

/** True only for zero-stutter runtime knobs permitted to auto-adjust silently during active gameplay (#1273). */
export function isZeroStutterLiveKnob(setting: string): setting is ZeroStutterLiveKnob {
  return (ZERO_STUTTER_LIVE_KNOBS as readonly string[]).includes(setting)
}

export const AUTODETECT_VERSION = 2
/** Bump whenever shader or per-tier pass costs change enough to invalidate cached GPU probe rates. */
export const BENCH_VERSION = 3
export const AUTODETECT_STORAGE_KEY = 'village.autodetect'
export const AUTODETECT_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Minimum backing pixel count ratio change before a window/monitor resize re-evaluates auto quality. */
export const RESIZE_REEVAL_RATIO = 1.25
/** Cap backing canvas pixels on `'constrained'` memory to match `BUDGETS.phone.maxCanvasPixels` / `PHONE_MAX_CANVAS_PIXELS` (#1600, #1704). */
export const CONSTRAINED_MAX_CANVAS_PIXELS = PHONE_MAX_CANVAS_PIXELS
/** Cap backing canvas pixels on `'min'` (`fastShade`) quality tier (480k px / 800x600 pixel count, #941). */
export const MIN_QUALITY_MAX_CANVAS_PIXELS = 480_000

export interface AdapterHints {
  readonly vendor?: string
  readonly architecture?: string
  readonly device?: string
  readonly description?: string
  readonly gpu?: string
  readonly isFallbackAdapter?: boolean
  readonly hasCompute?: boolean
  readonly canF16?: boolean
  /** True on iOS/iPadOS WebKit browsers (serial Metal pipeline queue + 2 GB jetsam ceiling + single-pass TSR, #1272). */
  readonly isAppleMobileWebKit?: boolean
  readonly maxTextureDimension2D?: number
  readonly maxBufferSize?: number
  readonly maxStorageBufferBindingSize?: number
  readonly vramGiB?: number
}

export interface MemoryEnv {
  readonly touch: number
  readonly shortSide: number
  readonly ua: string
  readonly hasUaData: boolean
  readonly deviceMemory?: number
  readonly hardwareConcurrency?: number
  readonly maxBufferSize?: number
  readonly qualityTier?: AutoQualityTier
  /** Explicit `?tier=` override (`phone`, `tablet`, `igpu`, `desktop`, `ultra`, `xr`, `constrained`, `standard`, `large`, `auto`). */
  readonly override?: string | null
}

export interface InputEnv {
  readonly touch: number
  readonly shortSide: number
  /** True when the primary or any attached pointer is fine (mouse / trackpad, e.g. `(any-pointer: fine)`). */
  readonly finePointer: boolean
}

export interface GpuRates {
  /** Measured or estimated raymarch+shade cost in ms per rendered megapixel (probe-calibrated units). */
  readonly marchMpMs: number
  /** Measured or estimated screen-space compute/memory-bandwidth cost in ms per output megapixel. */
  readonly bwMpMs: number
  readonly source: 'probe' | 'prior'
}

export interface AutoDetectCacheEntry {
  readonly v: number
  readonly benchVersion: number
  readonly fingerprint: string
  readonly marchMpMs: number
  readonly bwMpMs: number
  readonly measuredAt: number
}

export interface DisplayHints {
  readonly cssWidth: number
  readonly cssHeight: number
  readonly dpr: number
  /** Display refresh rate in Hz (default 60 until `RefreshMeter.known` reports otherwise). */
  readonly refreshHz?: number
  readonly xr?: boolean
  /** Optional memory-tier canvas pixel cap (defaults to `CONSTRAINED_MAX_CANVAS_PIXELS` on `'constrained'`, `Infinity` otherwise). */
  readonly budgetMaxCanvasPixels?: number
  /** Optional memory-tier max render scale (defaults to `0.67` on `'constrained'` matching `BUDGETS.phone.maxRenderScale`, `1.0` otherwise). */
  readonly budgetMaxRenderScale?: number
}

export interface TierCostBreakdown {
  readonly tier: AutoQualityTier
  readonly predictedMs: number
  readonly targetMs: number
  readonly headroomMs: number
  readonly outputPixels: number
  readonly renderPixels: number
  readonly allowed: boolean
}

export interface AutoDetectDecision {
  readonly tier: AutoQualityTier
  readonly memoryTier: MemoryTier
  readonly reason: 'fallback' | 'no-compute' | 'cost-model'
  readonly rates: GpuRates
  readonly breakdown: readonly TierCostBreakdown[]
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem?(key: string, value: string): void
  removeItem?(key: string): void
}

/**
 * True on iOS and iPadOS WebKit browsers (Safari, `CriOS`, `FxiOS`, `EdgiOS`, iPadOS desktop-mode Safari,
 * and macOS `WKWebView` shaped as mobile in `webkit-footprint.mjs`), where `com.apple.WebKit.WebContent`
 * hits a hard 2048 MB per-process jetsam kill regardless of device RAM.
 * Explicitly excludes Chromium/Firefox/Edge/Opera on Windows/Linux/Android (whose UAs also include
 * `AppleWebKit/537.36` and may have `maxTouchPoints > 0` on touch laptops).
 */
export function isAppleMobileWebKit(ua: string, touch: number, hasUaData: boolean): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return true
  if (/Macintosh/i.test(ua) && touch > 1 && !hasUaData && !/(?:Chrome|Chromium|Firefox|Edg|OPR)\//i.test(ua)) {
    return true
  }
  return false
}

/**
 * Classifies the OS memory & streaming ceiling without conflating phone vs tablet screen width with GPU speed:
 * - `'constrained'`: all iOS/iPadOS WebKit, small touch screens (Android phones & Playwright `PHONE_CONTEXT`),
 *   and `<= 4 GB` low-RAM devices.
 * - `'large'`: high-core (`>= 12`) + large-buffer (`>= 2 GiB`) unconstrained desktops running `'ultra'` quality
 *   (or explicit `?tier=ultra`), so multi-core desktops with integrated GPUs never get 24M far faces or 240 Hz sim.
 * - `'standard'`: all other desktops/laptops.
 */
export function memoryTierOf(env: MemoryEnv): MemoryTier {
  const ov = typeof env.override === 'string' ? env.override.trim().toLowerCase() : ''
  if (ov && ov !== 'auto') {
    if (ov === 'phone' || ov === 'tablet' || ov === 'constrained') return 'constrained'
    if (ov === 'ultra' || ov === 'large') return 'large'
    if (ov === 'desktop' || ov === 'igpu' || ov === 'standard' || ov === 'xr') return 'standard'
  }
  if (
    (env.touch > 0 && env.shortSide < 600)
    || isAppleMobileWebKit(env.ua, env.touch, env.hasUaData)
    || (env.deviceMemory !== undefined && Number.isFinite(env.deviceMemory) && env.deviceMemory <= 4)
  ) {
    return 'constrained'
  }
  const bigBuf = (env.maxBufferSize ?? 0) >= 2 * (1 << 30)
  const manyCores = (env.hardwareConcurrency ?? 0) >= 12
  if (manyCores && bigBuf && env.qualityTier === 'ultra') return 'large'
  return 'standard'
}

/**
 * Maps `MemoryTier` + orthogonal `xr` flag to the engine's `BudgetTier` table in `bay.ts` (`BUDGETS`).
 * Both phones and iPads map to `'phone'` (the tested 2048 MB jetsam-safe ceiling) so iPadOS receives every
 * Rust `Tier::Phone` and JS streaming/eviction guard.
 */
export function memoryTierToBudgetTier(memoryTier: MemoryTier, xr = false): BudgetTier {
  if (xr) return 'xr'
  if (memoryTier === 'constrained') return 'phone'
  if (memoryTier === 'large') return 'ultra'
  return 'desktop'
}

/**
 * True only when the device is a touch-only phone screen without a fine pointer (mouse/trackpad).
 * Kept separate from `MemoryTier` so a 4 GB non-touch laptop or an iPad with Magic Keyboard/trackpad
 * never has mouse look or pointer-lock disabled.
 */
export function isTouchOnlyInput(env: InputEnv): boolean {
  return env.touch > 0 && env.shortSide < 600 && !env.finePointer
}

/** Resolution-independent hardware fingerprint used strictly as a local cache key in `save.prefs`. */
export function hardwareFingerprint(hints: AdapterHints): string {
  const norm = (s: string | undefined) => (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  const storageGiB = hints.maxStorageBufferBindingSize
    ? Math.max(0, Math.round(hints.maxStorageBufferBindingSize / (256 * (1 << 20)))) // 256 MiB buckets
    : 0
  return [
    norm(hints.vendor),
    norm(hints.architecture),
    norm(hints.device),
    norm(hints.description || hints.gpu),
    hints.isFallbackAdapter ? 'fb1' : 'fb0',
    hints.canF16 ? 'f16' : 'f32',
    `s${storageGiB}`,
  ].join('|')
}

export function readAutoDetectCache(
  storage: StorageLike | null | undefined,
  fingerprint: string,
  nowMs = Date.now(),
): GpuRates | null {
  try {
    const raw = storage?.getItem(AUTODETECT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AutoDetectCacheEntry> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (parsed.v !== AUTODETECT_VERSION || parsed.benchVersion !== BENCH_VERSION) return null
    if (parsed.fingerprint !== fingerprint) return null
    if (
      typeof parsed.marchMpMs !== 'number' || !Number.isFinite(parsed.marchMpMs) || parsed.marchMpMs <= 0
      || typeof parsed.bwMpMs !== 'number' || !Number.isFinite(parsed.bwMpMs) || parsed.bwMpMs <= 0
      || typeof parsed.measuredAt !== 'number' || !Number.isFinite(parsed.measuredAt)
    ) {
      return null
    }
    const age = nowMs - parsed.measuredAt
    if (age > AUTODETECT_TTL_MS || age < -60_000) return null
    return { marchMpMs: parsed.marchMpMs, bwMpMs: parsed.bwMpMs, source: 'probe' }
  } catch {
    return null
  }
}

export function writeAutoDetectCache(
  storage: StorageLike | null | undefined,
  fingerprint: string,
  rates: GpuRates,
  nowMs = Date.now(),
): boolean {
  if (rates.source !== 'probe') return false
  if (!(rates.marchMpMs > 0) || !Number.isFinite(rates.marchMpMs)) return false
  if (!(rates.bwMpMs > 0) || !Number.isFinite(rates.bwMpMs)) return false
  try {
    if (!storage?.setItem) return false
    const entry: AutoDetectCacheEntry = {
      v: AUTODETECT_VERSION,
      benchVersion: BENCH_VERSION,
      fingerprint,
      marchMpMs: Math.round(rates.marchMpMs * 1000) / 1000,
      bwMpMs: Math.round(rates.bwMpMs * 1000) / 1000,
      measuredAt: Math.round(nowMs),
    }
    storage.setItem(AUTODETECT_STORAGE_KEY, JSON.stringify(entry))
    return true
  } catch {
    return false
  }
}

export function clearAutoDetectCache(storage: StorageLike | null | undefined): boolean {
  try {
    if (!storage) return false
    if (storage.removeItem) storage.removeItem(AUTODETECT_STORAGE_KEY)
    else storage.setItem?.(AUTODETECT_STORAGE_KEY, '')
    return true
  } catch {
    return false
  }
}

/**
 * Lean cold-start prior used only when the live GPU probe is bypassed (`?bench=0`, `navigator.webdriver`,
 * `document.hidden`) or fails. Grounded in what Dawn/WebKit actually expose (`vendor`, `architecture`,
 * `isFallbackAdapter`, limits) plus minimal description fallbacks, returning rates in the same
 * probe-calibrated ms/MP units as `probeGpuCapacity()`.
 */
export function priorRatesFor(hints: AdapterHints, memoryTier: MemoryTier): GpuRates {
  if (hints.isFallbackAdapter || hints.hasCompute === false) {
    return { marchMpMs: 28, bwMpMs: 14, source: 'prior' }
  }
  const vendor = (hints.vendor ?? '').toLowerCase()
  const arch = (hints.architecture ?? '').toLowerCase()
  const name = [hints.description, hints.device, hints.gpu].filter(Boolean).join(' ')

  if (/\b(llvmpipe|swiftshader)\b/i.test(name)) {
    return { marchMpMs: 28, bwMpMs: 14, source: 'prior' }
  }
  // Low-throughput desktop integrated GPUs (Intel Gen9/11/12LP/Xe-LPG UHD/Iris, AMD Vega 3-8).
  const intelWeakArch = vendor === 'intel' && /^(gen-(9|11|12lp)|xe-?lpg?)$/.test(arch)
  const intelWeakName = /\bintel\b/i.test(name) && /\b(uhd|hd\s+graphics|iris|integrated)\b/i.test(name) && !/\barc\b/i.test(name)
  const genericWeakName = /\b(uhd\s+graphics|hd\s+graphics|iris\s+(?:plus|xe)|radeon\s+vega\s+[3678]\b)\b/i.test(name)
  if (intelWeakArch || intelWeakName || genericWeakName) {
    return { marchMpMs: 8.5, bwMpMs: 4.8, source: 'prior' }
  }
  // Flagship discrete desktop GPUs (RTX 4080/4090/5080/5090, RX 7900 XTX / 9070 XT, or >=20 GiB VRAM).
  const capable16k = (hints.maxTextureDimension2D ?? 16384) >= 16384
  if (
    memoryTier !== 'constrained'
    && capable16k
    && (/\brtx\s*(4080|4090|5080|5090)\b|\b(7900\s*xtx|9070\s*xt)\b/i.test(name) || (hints.vramGiB ?? 0) >= 20)
  ) {
    return { marchMpMs: 0.18, bwMpMs: 0.11, source: 'prior' }
  }
  // Apple Silicon desktop Macs (M1-M4) when live GPU probing is bypassed (`webdriver`, `?bench=0`):
  // grounded in measured M1 Pro probe throughput (`marchMpMs ≈ 1.31, bwMpMs ≈ 0.25`) rather than
  // falling through to the discrete RTX 3060/4060 desktop prior or mobile prior (including Chromium/Dawn
  // `--phone` emulation on macOS which exposes `architecture: 'metal-3'` even with an iPhone UA, #1654).
  if (vendor === 'apple' && (!hints.isAppleMobileWebKit || arch === 'metal-3')) {
    return { marchMpMs: 1.31, bwMpMs: 0.25, source: 'prior' }
  }
  // Mid-range mobile / handheld APUs (Radeon 680M/780M/880M/890M, Steam Deck Van Gogh/Aerith, constrained Apple/Adreno/Mali).
  // iOS/iPadOS phones & iPads are NOT forced to a pessimistic prior (#1573): live GPU probing measures actual
  // Apple Silicon throughput, while `memoryTier === 'constrained'` keeps the 2048 MB jetsam memory ceiling separate.
  if (
    memoryTier === 'constrained'
    || /\b(680m|780m|880m|890m|van\s*gogh|aerith|adreno|mali)\b/i.test(name)
    || (vendor === 'amd' && /^rdna-?2$/.test(arch) && /custom|van\s*gogh|aerith/i.test(name))
  ) {
    return { marchMpMs: 1.15, bwMpMs: 0.65, source: 'prior' }
  }
  // Standard discrete desktop GPU (RTX 3060/4060 class).
  return { marchMpMs: 0.55, bwMpMs: 0.30, source: 'prior' }
}

/**
 * Per-tier GPU workload coefficients expressed strictly in probe-equivalent megapixels so that every
 * GPU pass (including resolution-independent 3D GI cascades, 3D froxel grids, sun shadow tiles, and
 * dynamic shadows) scales linearly with actual GPU throughput (`marchMpMs`, `bwMpMs`) across the ~40x
 * range from Intel UHD 770 to RTX 5090.
 *
 * Calibrated to M1 Pro reference (`marchMpMs ≈ 1.0`, `bwMpMs ≈ 0.55`, Embarcadero 10 PM chase camera
 * in `.agents/skills/performance/references/per-pixel-cost.md` plus `#841` prepared TSR & `#1600` Track C tier matrix):
 *   - `min`: fast-shade + 480k pixel cap + coarse marchDetail 2.25 + 128 primary steps, zero GI/volumetrics/TSR/V2–V4.
 *   - `med`: full shade + GTAO + sparseVis + 512 dynShadows + TSR + RCAS + high-ROI Track C (`contactShadows`, `upperWindow`, `groundTrails: low`, `roadSurface: layered`, `heroSurface: standard`, `charPbrLod: med`), 1080p desktop cap, zero GI/ReSTIR/volClouds/froxelFog/V4.
 *   - `high`: adds 3-cascade VoxelGI + ReSTIR-DI + splitRefl + 128x72x48 froxels + 1024 dynShadows + Track C V1–V3 + paced V4 optics.
 *   - `ultra`: adds 200x112x80 froxels, volClouds, 2048 dynShadows, 256 env probes, full V4 compute fluids/vortices/motion blur, and 0.85 minRenderScale.
 *
 * `targetRenderMP` lets TSR tiers scale cleanly to 4K (where `0.50` scale is already full 1080p internal)
 * clamped inside `[minNominalScale, maxNominalScale]` so we never evaluate at muddy `< 0.50` scale.
 */
interface TierCostModel {
  readonly kMarch: number
  readonly fixedMarchMP: number
  readonly kBw: number
  readonly fixedBwMP: number
  readonly minNominalScale: number
  readonly maxNominalScale: number
  readonly targetRenderMP: number
  readonly maxCanvasPixels: number
}

export const TIER_COST_MODELS: Readonly<Record<AutoQualityTier, TierCostModel>> = {
  min: {
    kMarch: 5.8,
    fixedMarchMP: 1.2,
    kBw: 1.6,
    fixedBwMP: 0.4,
    minNominalScale: 0.75,
    maxNominalScale: 0.80,
    targetRenderMP: 0.65,
    maxCanvasPixels: MIN_QUALITY_MAX_CANVAS_PIXELS,
  },
  med: {
    kMarch: 6.15,
    fixedMarchMP: 1.35,
    kBw: 2.0,
    fixedBwMP: 0.95,
    minNominalScale: 0.50,
    maxNominalScale: 0.75,
    targetRenderMP: 1.45,
    maxCanvasPixels: DESKTOP_MED_MAX_CANVAS_PIXELS,
  },
  high: {
    kMarch: 8.6,
    fixedMarchMP: 3.1,
    kBw: 3.2,
    fixedBwMP: 3.2,
    minNominalScale: 0.55,
    maxNominalScale: 0.75,
    targetRenderMP: 1.50,
    maxCanvasPixels: Infinity,
  },
  ultra: {
    kMarch: 9.2,
    fixedMarchMP: 4.8,
    kBw: 4.0,
    fixedBwMP: 6.6,
    minNominalScale: 0.67,
    maxNominalScale: 0.85,
    targetRenderMP: 2.80,
    maxCanvasPixels: Infinity,
  },
}

/** Constant JS + WebGPU command-encode / submit floor (ms), independent of GPU shader speed. */
export const CPU_SUBMIT_OVERHEAD_MS = 0.8
/** Fraction of target frame budget the predicted GPU time must fit inside (20% safety margin for worst-case views). */
export const TARGET_HEADROOM_SHARE = 0.80
/**
 * A tier is taken only when its predicted time is this far (share of the headroom budget) inside the budget. Two boots of
 * one M1 Pro read within 5% of each other and still tiered differently, because the machine sat on `med`'s edge (12.8 to
 * 14.1 ms against 13.3): a reading as close to the edge as that cannot be told from the edge, so it is not given the
 * higher tier, and the same machine gets the same tier from every boot (#943).
 */
export const TIER_DECISION_BAND = 0.08

/** Backing canvas pixels for a tier, matching `main.ts`'s `Math.min(dpr, 2)` clamp and budget/tier pixel caps. */
export function effectiveDisplayPixels(
  display: DisplayHints,
  tier: AutoQualityTier,
  memoryTier: MemoryTier,
): number {
  const effDpr = Math.min(Math.max(0.5, Number.isFinite(display.dpr) ? display.dpr : 1), 2)
  const w = Math.max(1, Math.round(Math.max(1, display.cssWidth) * effDpr))
  const h = Math.max(1, Math.round(Math.max(1, display.cssHeight) * effDpr))
  const raw = w * h
  // Match `qualitySpecFor(tier, true)` on `'constrained'` memory (`med` caps to 1.44M px, `high`/`ultra` to 1.60M px, #1600, #1704)
  // so 12.9" iPads aren't scored against a stale 2.07M px target they never actually render.
  const constrainedCap = tier === 'med' ? PHONE_MED_MAX_CANVAS_PIXELS : CONSTRAINED_MAX_CANVAS_PIXELS
  const budgetCap = display.budgetMaxCanvasPixels !== undefined
    ? (memoryTier === 'constrained' ? Math.min(display.budgetMaxCanvasPixels, constrainedCap) : display.budgetMaxCanvasPixels)
    : (memoryTier === 'constrained' ? constrainedCap : Infinity)
  const cap = Math.min(budgetCap, TIER_COST_MODELS[tier].maxCanvasPixels)
  return Number.isFinite(cap) && raw > cap ? cap : raw
}

/**
 * Target frame time (ms) for a tier on this display, matching `perf-mode.ts` `refreshesPerFrame`
 * (e.g. 60 Hz → 16.67 ms, 120 Hz → 16.67 ms, 144 Hz → 13.89 ms, 165 Hz → 18.18 ms, 75 Hz → 13.33 ms,
 * XR → 13.89 ms at 72 Hz, `min` → 33.33 ms 30 fps playable floor).
 */
export function targetFrameMs(tier: AutoQualityTier, display: DisplayHints): number {
  const hz = display.refreshHz && Number.isFinite(display.refreshHz) && display.refreshHz >= 30
    ? display.refreshHz
    : 60
  if (display.xr) {
    const xrFps = Math.max(72, Math.min(hz, 90))
    return 1000 / xrFps
  }
  if (tier === 'min') return 1000 / 30
  const vsyncs = refreshesPerFrame(hz, 60, LOCK_ROUNDING.performance, 30)
  const lockedFps = hz / Math.max(1, vsyncs)
  return 1000 / Math.max(30, lockedFps)
}

/**
 * Maximum auto-detected tier allowed by the memory ceiling:
 * On `'constrained'` memory (iOS/iPadOS WebKit 2048 MB jetsam + `<= 4 GB` devices), auto-detect caps at
 * `'med'` so VoxelGI + ReSTIR 3D clipmaps/face buffers never push `webkit-footprint.mjs --guard` past
 * `1640 MiB`. Players on high-RAM phones/iPads can still manually select `'high'` in Settings.
 */
export function maxAutoTierForMemory(memoryTier: MemoryTier): AutoQualityTier {
  return memoryTier === 'constrained' ? 'med' : 'ultra'
}

const TIER_ORDER: readonly AutoQualityTier[] = ['min', 'med', 'high', 'ultra']
const tierRank = (t: AutoQualityTier): number => TIER_ORDER.indexOf(t)

export function predictTierFrameMs(
  rates: GpuRates,
  display: DisplayHints,
  tier: AutoQualityTier,
  memoryTier: MemoryTier,
): TierCostBreakdown {
  const m = TIER_COST_MODELS[tier]
  const outputPixels = effectiveDisplayPixels(display, tier, memoryTier)
  const maxScale = display.budgetMaxRenderScale ?? (memoryTier === 'constrained' ? 0.67 : 1.0)
  const outMP = outputPixels / 1_000_000
  const wantedScale = outMP > 0 ? Math.sqrt(m.targetRenderMP / outMP) : m.maxNominalScale
  const nomScale = Math.min(maxScale, Math.max(m.minNominalScale, Math.min(m.maxNominalScale, wantedScale)))
  const renderPixels = Math.round(outputPixels * nomScale * nomScale)
  const renMP = renderPixels / 1_000_000
  const predictedMs =
    rates.marchMpMs * (m.kMarch * renMP + m.fixedMarchMP)
    + rates.bwMpMs * (m.kBw * outMP + m.fixedBwMP)
    + CPU_SUBMIT_OVERHEAD_MS
  const targetMs = targetFrameMs(tier, display)
  const budgetMs = targetMs * TARGET_HEADROOM_SHARE
  const allowed = tierRank(tier) <= tierRank(maxAutoTierForMemory(memoryTier))
  return {
    tier,
    predictedMs: Math.round(predictedMs * 100) / 100,
    targetMs: Math.round(targetMs * 100) / 100,
    headroomMs: Math.round((budgetMs - predictedMs) * 100) / 100,
    outputPixels,
    renderPixels,
    allowed,
  }
}

/**
 * Selects the highest `QualityTier` allowed by `memoryTier` whose predicted GPU frame time fits
 * inside `80%` of the display's target frame budget less `TIER_DECISION_BAND`, falling back to `'min'`.
 */
export function selectQualityTier(
  rates: GpuRates,
  display: DisplayHints,
  memoryTier: MemoryTier,
  hints: Pick<AdapterHints, 'isFallbackAdapter' | 'hasCompute' | 'isAppleMobileWebKit' | 'vendor' | 'architecture'> = {},
): AutoDetectDecision {
  // On non-WebKit constrained profiles (Android phones / macOS Chromium Dawn `--phone` emulation exposing
  // `architecture: 'metal-3'`), `qualitySpecFor('med', true)` enforces `minRenderScale = 0.95` (~1.19 MP on
  // 390x844 @2x) instead of the legacy 0.67 cap; evaluate `med` at its real render scale (#1654).
  const isDawnApple = (hints.vendor ?? '').toLowerCase() === 'apple' && (hints.architecture ?? '').toLowerCase() === 'metal-3'
  const medDisplay = memoryTier === 'constrained' && (!hints.isAppleMobileWebKit || isDawnApple) && display.budgetMaxRenderScale === undefined
    ? { ...display, budgetMaxRenderScale: 0.95 }
    : display
  const breakdown = TIER_ORDER.map((t) => {
    if (t === 'med' && medDisplay !== display) {
      const m = TIER_COST_MODELS.med
      const outputPixels = effectiveDisplayPixels(medDisplay, 'med', memoryTier)
      const outMP = outputPixels / 1_000_000
      const nomScale = 0.95
      const renderPixels = Math.round(outputPixels * nomScale * nomScale)
      const renMP = renderPixels / 1_000_000
      const predictedMs =
        rates.marchMpMs * (m.kMarch * renMP + m.fixedMarchMP)
        + rates.bwMpMs * (m.kBw * outMP + m.fixedBwMP)
        + CPU_SUBMIT_OVERHEAD_MS
      const targetMs = targetFrameMs('med', medDisplay)
      const budgetMs = targetMs * TARGET_HEADROOM_SHARE
      const allowed = tierRank('med') <= tierRank(maxAutoTierForMemory(memoryTier))
      return {
        tier: 'med' as const,
        predictedMs: Math.round(predictedMs * 100) / 100,
        targetMs: Math.round(targetMs * 100) / 100,
        headroomMs: Math.round((budgetMs - predictedMs) * 100) / 100,
        outputPixels,
        renderPixels,
        allowed,
      }
    }
    return predictTierFrameMs(rates, display, t, memoryTier)
  })
  if (hints.isFallbackAdapter) {
    return { tier: 'min', memoryTier, reason: 'fallback', rates, breakdown }
  }
  if (hints.hasCompute === false) {
    return { tier: 'min', memoryTier, reason: 'no-compute', rates, breakdown }
  }
  // Decouple GPU shading tier from form factor (#1573): flagship mobile GPUs (e.g. modern iPhones) are evaluated by
  // actual probed/modeled frame time just like desktop GPUs, while `memoryTier === 'constrained'` (`budgetTier: 'phone'`)
  // independently preserves the 2048 MB WebKit jetsam ceiling (`maxAutoTierForMemory('constrained') === 'med'`).
  let chosen: AutoQualityTier = 'min'
  for (let i = breakdown.length - 1; i >= 0; i--) {
    const b = breakdown[i]
    if (b.allowed && b.headroomMs >= (b.targetMs * TARGET_HEADROOM_SHARE) * TIER_DECISION_BAND) {
      chosen = b.tier
      break
    }
  }
  return { tier: chosen, memoryTier, reason: 'cost-model', rates, breakdown }
}

/** True when backing pixel count changed enough (e.g. moving window 1080p <-> 4K) to re-evaluate auto quality. */
export function shouldReevalOnResize(prevPixels: number, nextPixels: number): boolean {
  if (!(prevPixels > 0) || !(nextPixels > 0)) return false
  const ratio = nextPixels > prevPixels ? nextPixels / prevPixels : prevPixels / nextPixels
  return ratio >= RESIZE_REEVAL_RATIO
}

/** One step lower than `tier`, or `null` when already at `'min'`. */
export function lowerQualityTier(tier: AutoQualityTier): AutoQualityTier | null {
  const i = tierRank(tier)
  return i > 0 ? TIER_ORDER[i - 1] : null
}

/**
 * What a frame of `'min'` costs in the city against what the cost model says of it: a UHD 770 stands at 26 ms of GPU
 * work, and reads 13.5 to 32 ms from one boot to the next, mostly 15 to 18 (#1880). The model is for choosing between
 * tiers; whether the lowest one holds 60 is asked of the cost itself, or one fast reading aims such a chip at 60.
 */
export const MIN_COST_SHARE = 1.8

/**
 * True when even `'min'` cannot fit inside 60 fps Performance headroom on this display (e.g. integrated UHD 770 on an
 * ultrawide window, #941), so auto-detect boots directly into a locked 30 fps floor instead of juddering at 60.
 * Faster GPUs whose auto-detected tier happens to be `'min'` (e.g. AMD Z1 Extreme on ultrawide) stay at 60 fps.
 */
export function shouldDefaultTo30Fps(
  rates: GpuRates,
  display: DisplayHints,
  memoryTier: MemoryTier,
  tier: AutoQualityTier,
  hints: Pick<AdapterHints, 'isFallbackAdapter' | 'hasCompute'> = {},
): boolean {
  if (tier !== 'min' || display.xr) return false
  if (hints.isFallbackAdapter || hints.hasCompute === false) return true
  const minCost = predictTierFrameMs(rates, display, 'min', memoryTier)
  const perfTargetMs = targetFrameMs('med', display)
  return minCost.predictedMs * MIN_COST_SHARE > perfTargetMs
}

// ---------------------------------------------------------------------------------------------------------------
// Closed-loop runtime settler (session-only GPU-bound downshift fed from `res-governor.ts`)

export interface AutoSettlerConfig {
  /** Minimum elapsed active gameplay time (ms) before the settler can trigger its first downshift. */
  readonly warmupMs: number
  /** Sustained duration (ms) in low-scale limbo (`scale < lowScaleThreshold`) before downshifting. */
  readonly lowScaleDwellMs: number
  /** Scale below which a tier is considered "muddy limbo" even if `res-governor` holds 60 fps via `0.35` floor. */
  readonly lowScaleThreshold: number
  /** Sustained duration (ms) pinned at `floor` with shed steps or high late-frame share before downshifting. */
  readonly floorDwellMs: number
  /** Sustained duration (ms) of catastrophic GPU overload (>3x budget or <21 fps unclocked) before rescuing straight to `detectedTier` (#941). */
  readonly catastrophicDwellMs: number
  /** Shed step count at `floor` that counts as GPU exhaustion. */
  readonly shedTrigger: number
  /** Unclocked/clocked `lateShare` threshold at `floor` that counts as GPU exhaustion. */
  readonly lateShareTrigger: number
  /** `workCpuMs / budgetMs` above which the frame is CPU-bound (never downshift GPU quality for CPU stalls). */
  readonly cpuBoundShare: number
  /** Cooldown (ms) after a downshift before evaluating the new tier. */
  readonly cooldownMs: number
  /** Maximum automatic downshifts allowed in one session (3: Ultra may come down to Min). */
  readonly maxDownshifts: number
}

export const AUTO_SETTLER_DEFAULTS: AutoSettlerConfig = {
  warmupMs: 3500,
  lowScaleDwellMs: 4500,
  lowScaleThreshold: 0.50,
  floorDwellMs: 3500,
  catastrophicDwellMs: 900,
  shedTrigger: 2,
  lateShareTrigger: 0.35,
  cpuBoundShare: 0.65,
  cooldownMs: 5000,
  maxDownshifts: 3,
}

/** Allocation-free per-frame snapshot passed from `main.ts` / `res-governor.ts` into `AutoSettler.update`. */
export interface AutoSettlerSample {
  /** Frame delta in ms (clamped internally to avoid tab-switch spikes). */
  readonly dtMs: number
  /** True only during real outdoor gameplay when `autoDetected`, engaged, visible, settled, and not compiling. */
  readonly eligible: boolean
  readonly tier: AutoQualityTier
  /** True when the governor is actively driving dynamic resolution (`role === 'drive'`). */
  readonly driving: boolean
  readonly scale: number
  readonly floor: number
  readonly shed: number
  readonly clocked: boolean
  /** Total timed GPU cost (`marchMs + fixedGpuMs`), or 0 when unclocked. */
  readonly totalGpuMs: number
  readonly budgetMs: number
  readonly lateShare: number
  readonly workCpuMs: number
  /**
   * The governor gave the picture back because its floor, every step shed, does not hold the mode's frame
   * (res-governor.ts `given`, #941): the tier does not fit, wherever the scale has climbed back to under the lock.
   */
  readonly given?: boolean
  /** The governor reads the frame's whole GPU cost (res-governor.ts `whole`), not late intervals alone. */
  readonly whole?: boolean
  /** True when the session can fall back to a locked 30 fps floor once `'min'` is exhausted (non-XR, aiming above 30 fps, #941). */
  readonly canLock30?: boolean
  /** Hardware-probed safe tier for catastrophic-overload rescue when a higher saved tier is unplayable (#941). */
  readonly detectedTier?: AutoQualityTier
  /** True when `shouldDefaultTo30Fps` says even `'min'` cannot hold 60 fps on this GPU (#941). */
  readonly defaultLock30?: boolean
}

export interface AutoSettler {
  readonly downshifts: number
  /** True once `'min'` was exhausted and the settler committed to a session-only locked 30 fps fallback (#941). */
  readonly locked30: boolean
  /** Eligible play counted (ms), and how long the tier has looked exhausted (ms): what a check reads to say why it did or did not step down. */
  readonly activeMs: number
  readonly floorMs: number
  /** Eligible play the frame was called the thread's (ms), and play that looked exhausted (ms), over the session. */
  readonly cpuBoundMs: number
  readonly exhaustedMs: number
  /** Feeds one frame's governor telemetry. Returns the next lower tier when a downshift should occur, else `null`. */
  update(sample: AutoSettlerSample, detectedTier?: AutoQualityTier, defaultLock30?: boolean): AutoQualityTier | null
  /** Resets timers and session downshift budget (call after manual Settings Auto-detect click). */
  reset(): void
}

/**
 * Session-only closed-loop safety net (#941, #1273): watches `res-governor.ts` during real outdoor gameplay.
 *
 * Hard rule (#1273): NEVER triggers stutter-inducing quality-tier switches during active gameplay (no shader
 * recompiles, no render-target reallocations, no `"Applying graphics settings, please wait..."` freezes).
 * Live auto-adjustment is strictly restricted to zero-stutter runtime knobs: `res-governor.ts` render scale &
 * pre-warmed quality steps, plus a silent session-only 30 fps pacer lock (`locked30`) when sustained GPU
 * overload persists at the governor's floor. Always returns `null` for tier switches and never overwrites
 * the 30-day cached probe rates.
 */
export function createAutoSettler(config: Partial<AutoSettlerConfig> = {}): AutoSettler {
  const c: AutoSettlerConfig = { ...AUTO_SETTLER_DEFAULTS, ...config }
  let activeMs = 0
  let floorMs = 0
  let catastrophicMs = 0
  // Sliding wall-time window (exact arithmetic mean `winSumMs / winCount`) for unclocked sustained-throughput rescue (#941).
  const WIN_CAP = 256
  const winTargetMs = Math.min(500, Math.max(100, Math.floor(c.catastrophicDwellMs * 0.6)))
  const winDts = new Float64Array(WIN_CAP)
  let winHead = 0, winCount = 0, winSumMs = 0
  let partialGpuHits = 0
  const clearWin = () => { winHead = 0; winCount = 0; winSumMs = 0; partialGpuHits = 0 }
  const pushWin = (dt: number) => {
    if (winCount === WIN_CAP) {
      winSumMs -= winDts[winHead]!
      winHead = (winHead + 1) % WIN_CAP
      winCount--
    }
    winDts[(winHead + winCount) % WIN_CAP] = dt
    winCount++
    winSumMs += dt
    while (winCount > 1 && winSumMs - winDts[winHead]! >= winTargetMs) {
      winSumMs -= winDts[winHead]!
      winHead = (winHead + 1) % WIN_CAP
      winCount--
    }
  }
  let cooldownMs = 0
  const downshifts = 0
  let locked30 = false
  let lastCanLock30 = false
  let cpuBoundMs = 0, exhaustedMs = 0
  let lastTier: AutoQualityTier | null = null

  return {
    get downshifts() { return downshifts },
    get locked30() { return locked30 },
    get activeMs() { return activeMs },
    get floorMs() { return floorMs },
    get cpuBoundMs() { return cpuBoundMs },
    get exhaustedMs() { return exhaustedMs },
    update(s: AutoSettlerSample, _detectedArg?: AutoQualityTier, _defaultLock30Arg?: boolean): AutoQualityTier | null {
      // Another tier (one the player manually chose in Settings) starts its dwell from nothing.
      if (s.tier !== lastTier) { lastTier = s.tier; floorMs = 0; catastrophicMs = 0; clearWin(); locked30 = false }
      // If the player returns to >30 fps while staying on the same tier, re-arm the zero-stutter locked-30 fallback (#941).
      const wantCanLock30 = !!s.canLock30
      if (wantCanLock30 && !lastCanLock30 && locked30) { locked30 = false; floorMs = 0 }
      lastCanLock30 = wantCanLock30
      if (!s.eligible) {
        if (!s.whole) { floorMs = 0 }
        // A catastrophic overload is a short burst: half of one from before an interruption must not finish it.
        catastrophicMs = 0
        clearWin()
        return null
      }
      if (!s.driving) {
        floorMs = 0
        catastrophicMs = 0
        clearWin()
        return null
      }
      // Only the zero-stutter session-only 30 fps pacer lock may engage live during gameplay (#1273).
      const canFallback30 = wantCanLock30 && !locked30
      if (!canFallback30) {
        floorMs = 0
        catastrophicMs = 0
        clearWin()
        return null
      }
      if (!Number.isFinite(s.dtMs) || s.dtMs <= 0) return null
      const dt = s.dtMs > 500 ? 100 : s.dtMs

      if (cooldownMs > 0) {
        cooldownMs = Math.max(0, cooldownMs - dt)
        floorMs = 0
        catastrophicMs = 0
        clearWin()
        return null
      }

      const budget = s.budgetMs > 0 ? s.budgetMs : 16.67
      pushWin(dt)
      const winMeanMs = winCount > 0 ? winSumMs / winCount : dt

      const gpuLonger = !!s.whole && s.totalGpuMs > budget && s.totalGpuMs > s.workCpuMs
      const cpuBound = s.workCpuMs > budget * c.cpuBoundShare && !gpuLonger
      const catastrophicCpuBound = cpuBound && (!!s.whole || s.workCpuMs > Math.max(winMeanMs, dt) * 0.5)

      // Zero-stutter catastrophic overload fallback (#941, #1273, #2114): when sustained GPU overload exceeds >3x a 60 fps
      // frame (>50 ms whole GPU), <21 fps unclocked over the sliding throughput window, or <21 fps on a partial clock
      // (Apple WebGPU `clocked && !whole`) corroborated by measured GPU time (>2x budget and >1.5x CPU work), silently
      // engage the 30 fps pacer lock without switching tiers or recompiling shaders.
      const rescueBudget = Math.max(budget, 1000 / 60)
      const partialGpuOver = s.clocked && !s.whole && !catastrophicCpuBound
        && s.totalGpuMs > rescueBudget * 2.0 && s.totalGpuMs > s.workCpuMs * 1.5
      partialGpuHits = partialGpuOver ? Math.min(partialGpuHits + 1, 16) : 0
      const partialGpuCatastrophic = partialGpuHits >= 3
        && winSumMs >= winTargetMs && winMeanMs > rescueBudget * 2.8
      const catastrophic = !catastrophicCpuBound && (s.whole
        ? s.totalGpuMs > rescueBudget * 3.0
        : partialGpuCatastrophic || (!s.clocked && winSumMs >= winTargetMs && winMeanMs > rescueBudget * 2.8))
      const catastrophicNeed = s.whole
        ? c.catastrophicDwellMs
        : Math.max(100, c.catastrophicDwellMs - winTargetMs)
      if (catastrophic) {
        catastrophicMs += partialGpuCatastrophic ? Math.min(dt, 100) : dt
        if (catastrophicMs >= catastrophicNeed) {
          locked30 = true
          floorMs = 0
          catastrophicMs = 0
          clearWin()
          cooldownMs = c.cooldownMs
          return null
        }
      } else {
        catastrophicMs = Math.max(0, catastrophicMs - dt * 2)
      }

      activeMs += dt
      if (activeMs < c.warmupMs) return null

      if (cpuBound) {
        cpuBoundMs += dt
        floorMs = Math.max(0, floorMs - dt * 2)
        return null
      }

      // Governor is pinned at its floor and shedding quality steps, exceeding GPU budget, or missing frames.
      const atFloor = s.scale <= s.floor + 0.02
      const gpuExhausted = s.shed >= c.shedTrigger
        || s.lateShare > c.lateShareTrigger
        || (s.clocked && s.totalGpuMs > budget * 1.02)
      if ((atFloor && gpuExhausted) || s.given) { floorMs += dt; exhaustedMs += dt }
      else floorMs = Math.max(0, floorMs - dt * 2)

      if (floorMs >= c.floorDwellMs) {
        locked30 = true
        floorMs = 0
        catastrophicMs = 0
        clearWin()
        cooldownMs = c.cooldownMs
      }
      return null
    },
    reset() {
      lastTier = null
      cpuBoundMs = 0
      exhaustedMs = 0
      activeMs = 0
      floorMs = 0
      catastrophicMs = 0
      clearWin()
      cooldownMs = 0
      locked30 = false
      lastCanLock30 = false
    },
  }
}
