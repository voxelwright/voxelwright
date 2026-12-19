// Pure Node checks for hardware-, display-, and runtime-aware auto-detection (engine/page/auto-detect.ts).
//
//   node engine/test/auto-detect.mjs
import assert from 'node:assert/strict'
import {
  AUTODETECT_STORAGE_KEY,
  AUTODETECT_TTL_MS,
  BENCH_VERSION,
  CONSTRAINED_MAX_CANVAS_PIXELS,
  STUTTER_INDUCING_SETTINGS,
  ZERO_STUTTER_LIVE_KNOBS,
  clearAutoDetectCache,
  createAutoSettler,
  effectiveDisplayPixels,
  hardwareFingerprint,
  isAppleMobileWebKit,
  isTouchOnlyInput,
  isZeroStutterLiveKnob,
  memoryTierOf,
  memoryTierToBudgetTier,
  predictTierFrameMs,
  priorRatesFor,
  readAutoDetectCache,
  selectQualityTier,
  shouldDefaultTo30Fps,
  shouldReevalOnResize,
  targetFrameMs,
  writeAutoDetectCache,
} from '../page/auto-detect.ts'
import {
  createAutoDetectController,
  resolveBootAutoDetect,
  tierDisplay,
  shouldSkipBootProbe,
} from '../page/auto-detect-runtime.ts'
import { PHONE_MAX_CANVAS_PIXELS, PHONE_MED_MAX_CANVAS_PIXELS } from '../page/perf-mode.ts'
import { NOISY_SPREAD, PROBE_BW_SCALE, PROBE_MARCH_SCALE, probeGpuCapacity, summarize } from '../page/gpu-probe.ts'

const check = (name, fn) => {
  fn()
  console.log(`  ok  ${name}`)
}

const memStorage = () => {
  const m = new Map()
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
    map: m,
  }
}

console.log('auto-detect:')

check('iOS, iPadOS (Safari/CriOS/desktop UA), and macOS WKWebView all detect as Apple mobile WebKit; touch Windows/Linux laptops do not', () => {
  // iPhone Safari
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1', 5, false), true)
  // iPhone Chrome (CriOS - still WebKit!)
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1', 5, false), true)
  // iPadOS desktop-mode Safari (reports Macintosh, touch > 1, no userAgentData, no Chrome/)
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15', 5, false), true)
  // macOS WKWebView shaped like phone in webkit-footprint.mjs (no Safari/ token)
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)', 5, false), true)
  // Real macOS desktop Safari (no touch)
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15', 0, false), false)
  // Windows 32 GB touchscreen gaming laptop running Chrome (contains AppleWebKit/537.36 + Chrome/ + userAgentData)
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 10, true), false)
  // Linux touchscreen Chrome even without userAgentData
  assert.equal(isAppleMobileWebKit('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', 10, false), false)
})

check('memoryTierOf unifies iPhone & iPad under constrained, protects Android/Playwright/4GB, and gates large on ultra GPU', () => {
  const macDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Safari/605.1.15'
  const winChromeUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

  // iPhone 17 Pro Max -> constrained (2 GB WebKit jetsam)
  assert.equal(memoryTierOf({ touch: 5, shortSide: 440, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15', hasUaData: false }), 'constrained')
  // 13" M4 iPad Pro (1032x1376) -> ALSO constrained (same WebKit jetsam!)
  assert.equal(memoryTierOf({ touch: 5, shortSide: 1032, ua: macDesktopUa, hasUaData: false }), 'constrained')
  assert.equal(memoryTierToBudgetTier('constrained'), 'phone')
  // Playwright PHONE_CONTEXT (Headless Chromium, 390x844, touch=5, deviceMemory=undefined) -> constrained
  assert.equal(memoryTierOf({ touch: 5, shortSide: 390, ua: winChromeUa, hasUaData: true }), 'constrained')
  // 4 GB non-touch laptop -> constrained
  assert.equal(memoryTierOf({ touch: 0, shortSide: 1080, ua: winChromeUa, hasUaData: true, deviceMemory: 4 }), 'constrained')
  // Windows 32 GB touchscreen laptop -> standard (NOT misclassified by AppleWebKit UA string)
  assert.equal(memoryTierOf({ touch: 10, shortSide: 1080, ua: winChromeUa, hasUaData: true, deviceMemory: 8 }), 'standard')
  // Core i9 + Intel UHD 770 (24 threads, 4 GiB maxBufferSize, quality='min') -> standard, NOT large!
  assert.equal(memoryTierOf({ touch: 0, shortSide: 1440, ua: winChromeUa, hasUaData: true, hardwareConcurrency: 24, maxBufferSize: 4 * (1 << 30), qualityTier: 'min' }), 'standard')
  // Core i9 + RTX 4090 (24 threads, 4 GiB maxBufferSize, quality='ultra') -> large
  assert.equal(memoryTierOf({ touch: 0, shortSide: 1440, ua: winChromeUa, hasUaData: true, hardwareConcurrency: 24, maxBufferSize: 4 * (1 << 30), qualityTier: 'ultra' }), 'large')
  assert.equal(memoryTierToBudgetTier('large'), 'ultra')
  // XR stays orthogonal overlay
  assert.equal(memoryTierToBudgetTier('standard', true), 'xr')
  // Backwards-compatible ?tier= overrides
  assert.equal(memoryTierOf({ touch: 0, shortSide: 1440, ua: winChromeUa, hasUaData: true, override: 'tablet' }), 'constrained')
  assert.equal(memoryTierOf({ touch: 0, shortSide: 1440, ua: winChromeUa, hasUaData: true, override: 'ultra' }), 'large')
  assert.equal(memoryTierOf({ touch: 5, shortSide: 390, ua: winChromeUa, hasUaData: true, override: 'desktop' }), 'standard')
})

check('isTouchOnlyInput keeps mouse & pointer-lock working on 4 GB laptops and iPad trackpads', () => {
  // Phone without mouse -> touch-only
  assert.equal(isTouchOnlyInput({ touch: 5, shortSide: 440, finePointer: false }), true)
  // 4 GB non-touch laptop -> mouse works
  assert.equal(isTouchOnlyInput({ touch: 0, shortSide: 1080, finePointer: true }), false)
  // iPad with Magic Keyboard/trackpad -> mouse works
  assert.equal(isTouchOnlyInput({ touch: 5, shortSide: 1024, finePointer: true }), false)
  // iPad without trackpad (wide screen >= 600) -> still allows external mouse click if connected
  assert.equal(isTouchOnlyInput({ touch: 5, shortSide: 820, finePointer: false }), false)
})

check('fingerprint cache stores resolution-independent rates and enforces version/TTL/mismatch', () => {
  const store = memStorage()
  const fp = hardwareFingerprint({ vendor: 'Intel', architecture: 'gen-12lp', description: 'Intel(R) UHD Graphics 770', canF16: true, maxStorageBufferBindingSize: 1 << 30 })
  assert.equal(readAutoDetectCache(store, fp, 1000), null)
  // Prior rates are never persisted as probe cache
  assert.equal(writeAutoDetectCache(store, fp, { marchMpMs: 8.5, bwMpMs: 4.8, source: 'prior' }, 1000), false)
  assert.equal(writeAutoDetectCache(store, fp, { marchMpMs: 7.25, bwMpMs: 4.12, source: 'probe' }, 1000), true)

  const hit = readAutoDetectCache(store, fp, 1000 + 60_000)
  assert.deepEqual(hit, { marchMpMs: 7.25, bwMpMs: 4.12, source: 'probe' })
  // Different GPU fingerprint misses
  assert.equal(readAutoDetectCache(store, `${fp}-other`, 1000 + 60_000), null)
  // Expired entry misses
  assert.equal(readAutoDetectCache(store, fp, 1000 + AUTODETECT_TTL_MS + 1), null)
  // Stale benchVersion misses
  store.setItem(AUTODETECT_STORAGE_KEY, JSON.stringify({ v: 1, benchVersion: BENCH_VERSION - 1, fingerprint: fp, marchMpMs: 1, bwMpMs: 1, measuredAt: 1000 }))
  assert.equal(readAutoDetectCache(store, fp, 2000), null)
  // Clear removes entry
  writeAutoDetectCache(store, fp, { marchMpMs: 1.0, bwMpMs: 0.5, source: 'probe' }, 1000)
  clearAutoDetectCache(store)
  assert.equal(readAutoDetectCache(store, fp, 2000), null)
})

check('effectiveDisplayPixels clamps dpr to 2 and matches runtime constrained pixel caps on iPhone and iPad Pro (#1704)', () => {
  // iPhone 440x764 at dpr=3 clamped to dpr=2 (1,344,640 px, below 1.44M cap)
  const iphoneShortPx = effectiveDisplayPixels({ cssWidth: 440, cssHeight: 764, dpr: 3 }, 'med', 'constrained')
  assert.equal(iphoneShortPx, (440 * 2) * (764 * 2))
  // Tall 3x iPhone (440x956 -> 1,682,560 px) caps to PHONE_MED_MAX_CANVAS_PIXELS (1.44M) on med and PHONE_MAX_CANVAS_PIXELS (1.60M) on high
  assert.equal(effectiveDisplayPixels({ cssWidth: 440, cssHeight: 956, dpr: 3 }, 'med', 'constrained'), PHONE_MED_MAX_CANVAS_PIXELS)
  assert.equal(effectiveDisplayPixels({ cssWidth: 440, cssHeight: 956, dpr: 3 }, 'high', 'constrained'), PHONE_MAX_CANVAS_PIXELS)
  // 12.9"/13" iPad Pro at dpr=2 (5.42–5.68 MP) caps to 1.44M on med and 1.60M on high, matching qualitySpecFor(tier, true)
  const ipadPro = { cssWidth: 1366, cssHeight: 992, dpr: 2 }
  assert.equal(CONSTRAINED_MAX_CANVAS_PIXELS, PHONE_MAX_CANVAS_PIXELS)
  assert.equal(effectiveDisplayPixels(ipadPro, 'med', 'constrained'), PHONE_MED_MAX_CANVAS_PIXELS)
  assert.equal(effectiveDisplayPixels({ ...ipadPro, budgetMaxCanvasPixels: PHONE_MAX_CANVAS_PIXELS }, 'med', 'constrained'), PHONE_MED_MAX_CANVAS_PIXELS)
  assert.equal(effectiveDisplayPixels(ipadPro, 'high', 'constrained'), CONSTRAINED_MAX_CANVAS_PIXELS)
  // Min quality caps desktop 4K to MIN_QUALITY_MAX_CANVAS_PIXELS (480,000 px / 800x600, #941)
  const min4k = effectiveDisplayPixels({ cssWidth: 3840, cssHeight: 2160, dpr: 1 }, 'min', 'standard')
  assert.equal(min4k, 480_000)
})

check('targetFrameMs matches refreshesPerFrame on 60/120/144/165/75 Hz and XR', () => {
  assert.ok(Math.abs(targetFrameMs('high', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 }) - 16.667) < 0.05)
  assert.ok(Math.abs(targetFrameMs('high', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 120 }) - 16.667) < 0.05)
  // 144 Hz -> 2 refreshes = 72 fps = 13.89 ms
  assert.ok(Math.abs(targetFrameMs('high', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 144 }) - 13.889) < 0.05)
  // 75 Hz -> 1 refresh = 75 fps = 13.33 ms
  assert.ok(Math.abs(targetFrameMs('high', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 75 }) - 13.333) < 0.05)
  // min -> 30 fps playable floor = 33.33 ms
  assert.ok(Math.abs(targetFrameMs('min', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 144 }) - 33.333) < 0.05)
  // XR -> >=72 fps
  assert.ok(targetFrameMs('high', { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 72, xr: true }) <= 13.95)
})

check('analytical cost model classifies real GPU x display matrix accurately', () => {
  const hd = { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 }
  const qhd = { cssWidth: 2560, cssHeight: 1440, dpr: 1, refreshHz: 60 }
  const uw = { cssWidth: 3440, cssHeight: 1440, dpr: 1, refreshHz: 60 }
  const uhd4k = { cssWidth: 3840, cssHeight: 2160, dpr: 1, refreshHz: 60 }
  const iphone = { cssWidth: 440, cssHeight: 956, dpr: 3, refreshHz: 120 }
  const ipad = { cssWidth: 1376, cssHeight: 1032, dpr: 2, refreshHz: 120 }

  // Intel UHD 770 (iGPU) -> min at 1080p and 21:9
  const uhdRates = priorRatesFor({ vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770' }, 'standard')
  assert.equal(selectQualityTier(uhdRates, hd, 'standard').tier, 'min')
  assert.equal(selectQualityTier(uhdRates, uw, 'standard').tier, 'min')

  // Software fallback / no compute -> always min
  assert.equal(selectQualityTier({ marchMpMs: 0.2, bwMpMs: 0.1, source: 'probe' }, hd, 'standard', { isFallbackAdapter: true }).tier, 'min')
  assert.equal(selectQualityTier({ marchMpMs: 0.2, bwMpMs: 0.1, source: 'probe' }, hd, 'standard', { hasCompute: false }).tier, 'min')

  // Mid-range discrete desktop GPU (RTX 3060 / 4060 class, marchMpMs=0.48, bwMpMs=0.26):
  // High at 1080p, steps down to Med at 1440p and 4K! (0.52 / 0.28 put Med at 4K at 12.5 ms against a 13.3 ms budget:
  // on the edge, where the decision band (#943) gives the lower tier, so the fixture sits clear of it.)
  const midDesktop = { marchMpMs: 0.48, bwMpMs: 0.26, source: 'probe' }
  const mid1080 = selectQualityTier(midDesktop, hd, 'standard')
  const mid4k = selectQualityTier(midDesktop, uhd4k, 'standard')
  assert.equal(mid1080.tier, 'high')
  assert.equal(mid4k.tier, 'med')
  assert.ok(predictTierFrameMs(midDesktop, uhd4k, 'high', 'standard').predictedMs > predictTierFrameMs(midDesktop, hd, 'high', 'standard').predictedMs)

  // M1 Pro class (marchMpMs=1.0, bwMpMs=0.55): Med at 1080p (honestly skips GI/ReSTIR to hold 60 fps)
  assert.equal(selectQualityTier({ marchMpMs: 1.0, bwMpMs: 0.55, source: 'probe' }, hd, 'standard').tier, 'med')

  // Flagship RTX 4090 / 5090 (marchMpMs=0.16, bwMpMs=0.10) -> Ultra at 1440p and 4K
  const flagship = { marchMpMs: 0.16, bwMpMs: 0.10, source: 'probe' }
  assert.equal(selectQualityTier(flagship, qhd, 'large').tier, 'ultra')
  assert.equal(selectQualityTier(flagship, uhd4k, 'large').tier, 'ultra')

  // Fast constrained mobile chip (both Android and flagship iOS WebKit, #1573) -> Med (jetsam-safe cap), never forced to Min
  const fastPhone = { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }
  assert.equal(selectQualityTier(fastPhone, iphone, 'constrained', { isAppleMobileWebKit: false }).tier, 'med')
  const iphoneDecision = selectQualityTier(fastPhone, iphone, 'constrained', { isAppleMobileWebKit: true })
  assert.equal(iphoneDecision.tier, 'med', 'flagship iPhone GPU must not be forced into min tier (#1573)')
  assert.equal(iphoneDecision.memoryTier, 'constrained', 'iPhone keeps constrained 2 GB jetsam memory tier (#1573)')
  assert.equal(iphoneDecision.reason, 'cost-model')
  // Even a desktop-fast phone GPU stays capped at Med on constrained memory so GI/ReSTIR never trip 2048 MB jetsam
  const ultraFastPhone = { marchMpMs: 0.25, bwMpMs: 0.14, source: 'probe' }
  assert.equal(selectQualityTier(ultraFastPhone, iphone, 'constrained', { isAppleMobileWebKit: true }).tier, 'med')
  assert.equal(shouldDefaultTo30Fps(fastPhone, iphone, 'constrained', 'min', { isAppleMobileWebKit: true }), false, 'flagship iPhone holds 60 fps without locking to 30')
  // Slow/older mobile or throttled iPad (marchMpMs=4.5, bwMpMs=2.6) -> Min via cost model
  const slowMobile = { marchMpMs: 4.5, bwMpMs: 2.6, source: 'probe' }
  assert.equal(selectQualityTier(slowMobile, ipad, 'constrained', { isAppleMobileWebKit: true }).tier, 'min')

  // #1704 regression: 12.9" iPad Pro (M2 10-core Apple GPU, 1366x992 @2x, constrained) with Apple Silicon probe rates
  // (marchMpMs=1.60..1.75, bwMpMs=0.25..0.35) must classify as 'med' using the real 1.44M px cap, not 'min' from a stale 2.07M cap.
  const ipadM2 = { cssWidth: 1366, cssHeight: 992, dpr: 2, refreshHz: 120 }
  const m2Rates = { marchMpMs: 1.65, bwMpMs: 0.28, source: 'probe' }
  const m2Decision = selectQualityTier(m2Rates, ipadM2, 'constrained', { isAppleMobileWebKit: true })
  assert.equal(m2Decision.tier, 'med', `M2 iPad Pro must classify as med (got ${m2Decision.tier}, med predicted=${predictTierFrameMs(m2Rates, ipadM2, 'med', 'constrained').predictedMs.toFixed(2)} ms)`)
  // Prior rates for Apple mobile on iPad Pro 12.9" also stay safely inside med (not sitting 0.02 ms from min)
  const applePrior = priorRatesFor({ vendor: 'apple', isAppleMobileWebKit: true }, 'constrained')
  assert.equal(selectQualityTier(applePrior, ipadM2, 'constrained', { isAppleMobileWebKit: true }).tier, 'med')
  assert.ok(predictTierFrameMs(applePrior, ipadM2, 'med', 'constrained').predictedMs < 10.5)
  assert.ok(BENCH_VERSION >= 3, 'BENCH_VERSION >= 3 invalidates stale v2 constrained probe caches (#1704)')

  // Higher refresh target (144 Hz -> 72 fps / 13.89 ms) is stricter than 60 Hz (16.67 ms)
  const borderline = { marchMpMs: 0.72, bwMpMs: 0.38, source: 'probe' }
  const at60 = predictTierFrameMs(borderline, qhd, 'high', 'standard')
  const at144 = predictTierFrameMs(borderline, { ...qhd, refreshHz: 144 }, 'high', 'standard')
  assert.ok(at144.headroomMs < at60.headroomMs)
})

check('shouldReevalOnResize triggers only on >= 25% pixel count changes', () => {
  assert.equal(shouldReevalOnResize(1920 * 1080, 1920 * 1080), false)
  assert.equal(shouldReevalOnResize(1920 * 1080, 2000 * 1100), false)
  assert.equal(shouldReevalOnResize(1920 * 1080, 3840 * 2160), true)
  assert.equal(shouldReevalOnResize(3840 * 2160, 1920 * 1080), true)
})

check('ZERO_STUTTER_LIVE_KNOBS strictly separates zero-stutter runtime knobs from rebuild-inducing settings (#1273)', () => {
  for (const k of ZERO_STUTTER_LIVE_KNOBS) assert.equal(isZeroStutterLiveKnob(k), true, `${k} is zero-stutter`)
  for (const s of STUTTER_INDUCING_SETTINGS) assert.equal(isZeroStutterLiveKnob(s), false, `${s} must never auto-adjust live`)
  assert.equal(isZeroStutterLiveKnob('renderScale'), true)
  assert.equal(isZeroStutterLiveKnob('qualitySteps'), true)
  assert.equal(isZeroStutterLiveKnob('frameRateLock'), true)
  assert.equal(isZeroStutterLiveKnob('presetTier'), false)
  assert.equal(isZeroStutterLiveKnob('fastShade'), false)
  assert.equal(isZeroStutterLiveKnob('upscaleMode'), false)
})

check('AutoSettler (#1273): never auto-downshifts quality tiers during gameplay; only engages zero-stutter locked30 after GPU floor exhaustion', () => {
  const settler = createAutoSettler()
  const holding60 = {
    dtMs: 100,
    eligible: true,
    tier: 'high',
    driving: true,
    scale: 0.40,
    floor: 0.35,
    shed: 0,
    clocked: true,
    totalGpuMs: 14.0,
    budgetMs: 16.67,
    lateShare: 0.05,
    workCpuMs: 4.0,
    canLock30: true,
  }
  const exhausted = {
    ...holding60,
    scale: 0.35,
    floor: 0.35,
    shed: 3,
    totalGpuMs: 22.0,
    lateShare: 0.50,
  }

  // Ineligible frames (landing / calm / podium / compiling) never accumulate
  for (let i = 0; i < 100; i++) assert.equal(settler.update({ ...exhausted, eligible: false }), null)
  assert.equal(settler.locked30, false)
  // CPU-bound frames never engage GPU lock30 or downshift
  for (let i = 0; i < 120; i++) assert.equal(settler.update({ ...exhausted, workCpuMs: 13.0, totalGpuMs: 11.0 }), null)
  assert.equal(settler.locked30, false)
  // Dynamic resolution holding 60 fps above floor never shifts tier or drops to 30 fps
  for (let i = 0; i < 100; i++) assert.equal(settler.update(holding60), null)
  assert.equal(settler.downshifts, 0)
  assert.equal(settler.locked30, false)

  // Genuine GPU floor exhaustion: NEVER returns a quality tier downshift; silently locks to 30 fps after dwell.
  for (let i = 0; i < 60; i++) {
    assert.equal(settler.update(exhausted), null, 'settler must never return a tier downshift during gameplay (#1273)')
  }
  assert.equal(settler.downshifts, 0)
  assert.equal(settler.locked30, true)

  // Reset restores fresh state
  settler.reset()
  assert.equal(settler.downshifts, 0)
  assert.equal(settler.locked30, false)

  // Unclocked smooth 60 fps frames running at scale > floor with 0% late frames stay unlocked and never shift tier.
  const smoothInterval = createAutoSettler()
  const smoothSample = { ...holding60, dtMs: 16.7, tier: 'med', scale: 0.45, floor: 0.35, shed: 0, whole: false, clocked: false, lateShare: 0.0, totalGpuMs: 0, canLock30: true }
  for (let i = 0; i < 160; i++) {
    const ls = i === 95 ? 0.10 : 0.0
    assert.equal(smoothInterval.update({ ...smoothSample, lateShare: ls }), null)
  }
  assert.equal(smoothInterval.downshifts, 0)
  assert.equal(smoothInterval.locked30, false)
})

check('AutoSettler (#941, #1273): floor exhaustion and catastrophic rescue engage zero-stutter locked30 without tier changes, keeping all guards', () => {
  const play = {
    dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67, shed: 7, clocked: true,
    totalGpuMs: 22.8, budgetMs: 16.67, lateShare: 0.1, workCpuMs: 5, given: false, whole: true, canLock30: true,
  }
  // A chase whose world goes stale for a frame now and then: 2 s exhausted, a stale frame, 2 s more completes dwell.
  const s2 = createAutoSettler()
  for (let i = 0; i < 35; i++) s2.update(play) // the warm-up
  for (let i = 0; i < 20; i++) assert.equal(s2.update(play), null)
  assert.ok(s2.floorMs >= 1900, `counted ${s2.floorMs} ms`)
  assert.equal(s2.update({ ...play, eligible: false }), null)
  assert.ok(s2.floorMs >= 1900, 'an ineligible frame keeps what was counted')
  for (let i = 0; i < 25; i++) assert.equal(s2.update(play), null)
  assert.equal(s2.downshifts, 0)
  assert.equal(s2.locked30, true)
  // On late intervals alone (a phone) the same ineligible frame clears floorMs.
  const s4 = createAutoSettler(), phone = { ...play, dtMs: 25, whole: false, clocked: false }
  for (let i = 0; i < 220; i++) s4.update(phone)
  assert.ok(s4.floorMs >= 1900)
  s4.update({ ...phone, eligible: false })
  assert.equal(s4.floorMs, 0)
  // A Steam Deck at Ultra: thread works 11 ms of 16.7 but GPU takes 22.8 (longer pole -> GPU-bound -> locks 30, no tier change).
  const deck = createAutoSettler()
  for (let i = 0; i < 100; i++) assert.equal(deck.update({ ...play, workCpuMs: 11 }), null)
  assert.equal(deck.downshifts, 0)
  assert.equal(deck.locked30, true)
  // A partial clock (not the whole cost) is no proof the GPU is the longer pole: the thread's share still decides.
  const partial = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(partial.update({ ...play, workCpuMs: 11, whole: false }), null)
  assert.equal(partial.locked30, false)
  // Another tier starts its dwell from nothing.
  const swap = createAutoSettler()
  for (let i = 0; i < 35; i++) swap.update(play)
  for (let i = 0; i < 33; i++) swap.update(play)
  assert.ok(swap.floorMs > 3000 && !swap.locked30, `one sample short of the lock (${swap.floorMs} ms)`)
  swap.update({ ...play, eligible: false })
  assert.equal(swap.update({ ...play, tier: 'high' }), null)
  assert.ok(swap.floorMs <= 100, `the new tier's dwell starts over (${swap.floorMs} ms)`)
  // Eight tenths of a catastrophic burst, an interruption, one more frame: not a burst, so no lock (#1273).
  const burst = createAutoSettler()
  for (let i = 0; i < 8; i++) burst.update({ ...play, totalGpuMs: 85 })
  burst.update({ ...play, eligible: false })
  burst.update({ ...play, totalGpuMs: 85 })
  assert.equal(burst.locked30, false)
  const thread = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(thread.update({ ...play, workCpuMs: 12, totalGpuMs: 11.5 }), null)
  assert.ok(thread.cpuBoundMs > 10_000 && thread.exhaustedMs === 0 && !thread.locked30)
  // Without `canLock30`, returns null and does not lock.
  const s3 = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(s3.update({ ...play, tier: 'min', canLock30: false }), null)
  assert.equal(s3.locked30, false)

  // With `canLock30: true`, an exhausted `min` commits to the session-only locked 30 fps fallback (#941).
  const sLock = createAutoSettler()
  for (let i = 0; i < 35; i++) sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, canLock30: true })
  assert.equal(sLock.locked30, false)
  // CPU-bound frames at `min` must not lock to 30.
  for (let i = 0; i < 60; i++) sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 10, workCpuMs: 13, canLock30: true })
  assert.equal(sLock.locked30, false)
  // GPU-exhausted at `min` for floorDwellMs -> locks to 30.
  for (let i = 0; i < 40; i++) sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 28, workCpuMs: 4, canLock30: true })
  assert.equal(sLock.locked30, true)
  // Returning to >30 fps while staying on `min` (`canLock30: false -> true`) re-arms the fallback.
  sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 28, workCpuMs: 4, canLock30: false })
  sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 28, workCpuMs: 4, canLock30: true })
  assert.equal(sLock.locked30, false, 'returning to >30 fps at min re-arms locked30')
  for (let i = 0; i < 90; i++) sLock.update({ ...play, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 28, workCpuMs: 4, canLock30: true })
  assert.equal(sLock.locked30, true)
  sLock.reset()
  assert.equal(sLock.locked30, false)

  // Catastrophic overload rescue (#941, #1273): >3x whole GPU budget engages zero-stutter `locked30` in ~0.9 s
  // WITHOUT returning a tier downshift or triggering shader recompiles.
  const sCat = createAutoSettler()
  for (let i = 0; i < 12; i++) {
    assert.equal(sCat.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 85, budgetMs: 16.67, canLock30: true,
      detectedTier: 'min', defaultLock30: true,
    }), null, 'catastrophic overload must not switch quality tier mid-gameplay (#1273)')
  }
  assert.equal(sCat.downshifts, 0)
  assert.equal(sCat.locked30, true, 'catastrophic overload engages zero-stutter locked30')

  // Unclocked phone swapchain burst ([16.7, 16.7, 166.7] ms -> ~66.7 ms avg = 15 fps) engages locked30 without tier shift.
  const sBurst = createAutoSettler()
  const burstDts = [16.7, 16.7, 166.7]
  for (let i = 0; i < 30; i++) {
    assert.equal(sBurst.update({
      ...play, dtMs: burstDts[i % 3], tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 7, lateShare: 0.40, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null)
  }
  assert.equal(sBurst.downshifts, 0)
  assert.equal(sBurst.locked30, true)

  // Apple WebGPU partial clock (clocked: true, whole: false) under severe night GPU overload
  // (fb-20261219-224311Z-fb5407c5: ~61 ms frames, 43 ms partial GPU, 15 ms CPU) engages locked30 without tier shift (#2114).
  const sAppleGpu = createAutoSettler()
  for (let i = 0; i < 20; i++) {
    assert.equal(sAppleGpu.update({
      ...play, dtMs: 61, tier: 'med', whole: false, clocked: true, scale: 0.95, floor: 0.95,
      shed: 10, totalGpuMs: 43, workCpuMs: 15, lateShare: 0.9, budgetMs: 16.67, canLock30: true,
    }), null)
  }
  assert.equal(sAppleGpu.downshifts, 0)
  assert.equal(sAppleGpu.locked30, true, 'partial-clock Apple GPU catastrophic overload engages locked30 (#2114)')

  // Partial clock that is genuinely CPU-bound (10 ms GPU, 25 ms CPU, 61 ms frame) must NOT falsely lock 30 (#2114).
  const sAppleCpu = createAutoSettler()
  for (let i = 0; i < 30; i++) {
    assert.equal(sAppleCpu.update({
      ...play, dtMs: 61, tier: 'med', whole: false, clocked: true, scale: 0.95, floor: 0.95,
      shed: 10, totalGpuMs: 10, workCpuMs: 25, lateShare: 0.9, budgetMs: 16.67, canLock30: true,
    }), null)
  }
  assert.equal(sAppleCpu.locked30, false, 'CPU-bound partial-clock session does not trigger GPU locked30 (#2114)')

  // Isolated hitch on a partial clock (7 healthy 16 ms frames + one 400 ms spike reporting 43 ms GPU) must NOT lock 30 (#2114).
  const sAppleHitch = createAutoSettler()
  for (let i = 0; i < 7; i++) {
    assert.equal(sAppleHitch.update({
      ...play, dtMs: 16, tier: 'med', whole: false, clocked: true, scale: 1.0, floor: 0.95,
      shed: 0, totalGpuMs: 10, workCpuMs: 4, lateShare: 0.0, budgetMs: 16.67, canLock30: true,
    }), null)
  }
  assert.equal(sAppleHitch.update({
    ...play, dtMs: 400, tier: 'med', whole: false, clocked: true, scale: 0.95, floor: 0.95,
    shed: 10, totalGpuMs: 43, workCpuMs: 8, lateShare: 0.3, budgetMs: 16.67, canLock30: true,
  }), null)
  assert.equal(sAppleHitch.locked30, false, 'isolated 400 ms hitch on partial clock does not trigger locked30 (#2114)')

  // Mild overload on a fast GPU (22 ms vs 16.67 ms = 1.3x) does NOT trigger catastrophic rescue before warmup.
  const sNotCat = createAutoSettler()
  for (let i = 0; i < 20; i++) {
    assert.equal(sNotCat.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 22, budgetMs: 16.67, canLock30: true,
      detectedTier: 'min', defaultLock30: true,
    }), null)
  }
  assert.equal(sNotCat.locked30, false, '1.3x over-budget does not trigger catastrophic rescue before warmup')

  // High-refresh display (240 Hz, budget = 4.17 ms): healthy 77 fps (13 ms GPU) or 80 fps unclocked must NOT trigger catastrophic rescue.
  const s240 = createAutoSettler()
  for (let i = 0; i < 20; i++) {
    assert.equal(s240.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 13, budgetMs: 1000 / 240, canLock30: true,
      detectedTier: 'high', defaultLock30: false,
    }), null)
  }
  assert.equal(s240.locked30, false, 'healthy 77 fps on 240 Hz must not trigger catastrophic rescue')
  const s240Unclocked = createAutoSettler()
  for (let i = 0; i < 120; i++) {
    assert.equal(s240Unclocked.update({
      ...play, dtMs: 12.5, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.5, budgetMs: 1000 / 240, canLock30: true, detectedTier: 'high', defaultLock30: false,
    }), null)
  }
  assert.equal(s240Unclocked.locked30, false, 'healthy 80 fps unclocked on 240 Hz must not trigger catastrophic rescue')

  // Discontinuity spikes (>500 ms tab-switch/GC hitches) are ignored and never lock a healthy 60 fps device to 30 fps.
  const sHitch = createAutoSettler()
  for (let i = 0; i < 10; i++) {
    sHitch.update({
      ...play, dtMs: 16.7, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.1, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    })
  }
  assert.equal(sHitch.update({
    ...play, dtMs: 600, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
    shed: 0, lateShare: 0.5, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
  }), null)
  assert.equal(sHitch.update({
    ...play, dtMs: 4000, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
    shed: 0, lateShare: 0.5, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
  }), null)
  assert.equal(sHitch.locked30, false, 'two >500 ms discontinuity hitches must not trigger catastrophic rescue')

  // Sustained >500 ms frames (real <2 fps GPU overload) must still advance both catastrophic and ordinary dwells (#941).
  const sSlowCat = createAutoSettler()
  for (let i = 0; i < 12; i++) {
    assert.equal(sSlowCat.update({
      ...play, dtMs: 650, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.9, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null)
  }
  assert.equal(sSlowCat.locked30, true, 'sustained >500 ms overload must still trigger zero-stutter locked30')

  const sSlowFloor = createAutoSettler({ warmupMs: 200, floorDwellMs: 300, lock30DwellMs: 300 })
  for (let i = 0; i < 12 && !sSlowFloor.locked30; i++) {
    sSlowFloor.update({
      ...play, dtMs: 650, tier: 'min', whole: false, clocked: false, scale: 0.35, floor: 0.35,
      shed: 4, lateShare: 0.9, budgetMs: 16.67, canLock30: true,
    })
  }
  assert.equal(sSlowFloor.locked30, true, 'sustained >500 ms overload at min must still trigger locked-30 fallback')

  // Periodic isolated peaks on an unclocked 120 Hz device (ten 8.33 ms frames + one 200 ms frame = 38.8 fps mean)
  // must NOT accumulate catastrophic dwell or rescue (#941).
  const sPeak120 = createAutoSettler()
  for (let cycle = 0; cycle < 40; cycle++) {
    for (let j = 0; j < 10; j++) {
      assert.equal(sPeak120.update({
        ...play, dtMs: 8.33, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
        shed: 0, lateShare: 0.1, budgetMs: 8.33, canLock30: true, detectedTier: 'min', defaultLock30: true,
      }), null)
    }
    assert.equal(sPeak120.update({
      ...play, dtMs: 200, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.1, budgetMs: 8.33, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null, 'periodic 200 ms spikes inside 38.8 fps throughput must not trigger catastrophic rescue')
  }
  assert.equal(sPeak120.locked30, false)

  // Unclocked phone GPU stall with a 15 ms CPU spike inside a 200 ms stall + brief cold-shader pause still engages locked30 cleanly,
  // while genuine CPU-bound overload (50 ms CPU inside 66.7 ms frames) does NOT trigger GPU rescue.
  const sPhoneSpike = createAutoSettler()
  const spikeBurstDts = [16.7, 16.7, 200]
  for (let i = 0; i < 18; i++) {
    if (i === 5) {
      sPhoneSpike.update({
        ...play, eligible: false, dtMs: 200, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
        shed: 0, lateShare: 0.5, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
      })
      continue
    }
    const dtMs = spikeBurstDts[i % 3]
    assert.equal(sPhoneSpike.update({
      ...play, dtMs, workCpuMs: dtMs > 100 ? 15.7 : 3, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.35, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null)
  }
  assert.equal(sPhoneSpike.locked30, true, '15 ms CPU inside a 200 ms unclocked GPU stall must still engage locked30')

  const sTrueCpu = createAutoSettler()
  for (let i = 0; i < 30; i++) {
    assert.equal(sTrueCpu.update({
      ...play, dtMs: 66.7, workCpuMs: 50, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.9, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null)
  }
  assert.equal(sTrueCpu.locked30, false, 'genuine CPU-bound 15 fps frames must not trigger GPU catastrophic rescue')
})

check('shouldDefaultTo30Fps boots slow integrated GPUs into locked 30 at min while keeping fast GPUs and XR at 60+', () => {
  const uw = { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }
  const uhd = priorRatesFor({ vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770' }, 'standard')
  assert.equal(shouldDefaultTo30Fps(uhd, uw, 'standard', 'min'), true)
  // Even on a warm/fast probe reading of Intel UHD 770, min still boots deterministically at 30 fps (#941).
  assert.equal(shouldDefaultTo30Fps({ marchMpMs: 4.0, bwMpMs: 1.8, source: 'probe' }, uw, 'standard', 'min'), true)
  // One chip's readings swing from boot to boot (3.98 to 9.53 in 14 boots of a UHD 770, #1880), and its min costs 26 ms:
  // a reading a fifth under the fastest of them still aims at 30.
  for (const marchMpMs of [9.53, 3.98, 3.2]) {
    assert.equal(shouldDefaultTo30Fps({ marchMpMs, bwMpMs: 0.73, source: 'probe' }, { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 }, 'standard', 'min'), true, `a UHD 770 read at ${marchMpMs}`)
  }
  assert.equal(shouldDefaultTo30Fps(uhd, uw, 'standard', 'med'), false, 'only applies when tier is min')
  assert.equal(shouldDefaultTo30Fps(uhd, { ...uw, xr: true }, 'standard', 'min'), false, 'never locks XR to 30')
  const fastApu = { marchMpMs: 1.15, bwMpMs: 0.65, source: 'probe' }
  assert.equal(shouldDefaultTo30Fps(fastApu, uw, 'standard', 'min'), false, 'AMD Z1 Extreme holds 60 at min')
  assert.equal(shouldDefaultTo30Fps(fastApu, uw, 'standard', 'min', { isFallbackAdapter: true }), true)
  assert.equal(shouldDefaultTo30Fps(fastApu, uw, 'standard', 'min', { hasCompute: false }), true)
})

await (async () => {
  const winUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  const fakeGpu = (onDrain) => ({
    device: {
      lost: new Promise(() => {}),
      queue: { onSubmittedWorkDone: async () => { onDrain?.() } },
    },
  })

  // 1. Boot probe skips on webdriver, hidden tab, fallback, or ?bench=0; runs on normal cold boot & caches
  {
    const q = new URLSearchParams('')
    const hints = { vendor: 'nvidia', architecture: 'ada', description: 'RTX 4060', canF16: true, hasCompute: true, maxStorageBufferBindingSize: 2 * (1 << 30) }
    assert.equal(shouldSkipBootProbe({ query: q, isWebdriver: true, isHidden: false, adapterHints: hints }), true)
    assert.equal(shouldSkipBootProbe({ query: new URLSearchParams('bench=1'), isWebdriver: true, isHidden: false, adapterHints: hints }), false)
    assert.equal(shouldSkipBootProbe({ query: q, isWebdriver: false, isHidden: true, adapterHints: hints }), true)
    assert.equal(shouldSkipBootProbe({ query: new URLSearchParams('bench=0'), isWebdriver: false, isHidden: false, adapterHints: hints }), true)
    // Apple mobile WebKit runs the live boot GPU probe just like desktop so flagship phones tier by real GPU speed (#1573)
    assert.equal(shouldSkipBootProbe({ query: q, isWebdriver: false, isHidden: false, adapterHints: { ...hints, isAppleMobileWebKit: true } }), false)
    assert.equal(shouldSkipBootProbe({ query: q, isWebdriver: false, isHidden: false, adapterHints: { ...hints, isAppleMobileWebKit: false } }), false)

    const store = memStorage()
    let probeCalls = 0
    const mockProbe = async () => {
      probeCalls++
      return { rates: { marchMpMs: 0.16, bwMpMs: 0.10, source: 'probe' }, rawMarchMpMs: 0.20, rawBwMpMs: 0.045, wallMs: 55, marchBatches: 3, bwBatches: 3 }
    }
    const boot1 = await resolveBootAutoDetect({
      gpu: fakeGpu(),
      adapterHints: hints,
      memoryEnv: { touch: 0, shortSide: 1440, ua: winUa, hasUaData: true, hardwareConcurrency: 24, maxBufferSize: 4 * (1 << 30) },
      display: { cssWidth: 2560, cssHeight: 1440, dpr: 1, refreshHz: 60 },
      storage: store,
      query: q,
      isWebdriver: false,
      isHidden: false,
      nowMs: () => 10_000,
      probe: mockProbe,
    })
    assert.equal(probeCalls, 1)
    assert.equal(boot1.probed, true)
    assert.equal(boot1.qualityTier, 'ultra')
    assert.equal(boot1.memoryTier, 'large', 'high-core desktop + ultra probe upgrades to large memory tier')
    assert.equal(boot1.budgetTier, 'ultra')

    // Second boot with same GPU hits cache -> 0 probe calls!
    const boot2 = await resolveBootAutoDetect({
      gpu: fakeGpu(),
      adapterHints: hints,
      memoryEnv: { touch: 0, shortSide: 1440, ua: winUa, hasUaData: true, hardwareConcurrency: 24, maxBufferSize: 4 * (1 << 30) },
      display: { cssWidth: 3840, cssHeight: 2160, dpr: 1, refreshHz: 60 },
      storage: store,
      query: q,
      isWebdriver: false,
      isHidden: false,
      nowMs: () => 20_000,
      probe: mockProbe,
    })
    assert.equal(probeCalls, 1, 'repeat boot uses cached GPU rates without re-probing')
    assert.equal(boot2.probed, false)
    assert.equal(boot2.qualityTier, 'ultra')
    // Flagship iPhone (iOS Safari/WebKit) runs the live boot GPU probe and tiers into `med` while keeping `constrained` / `phone` jetsam caps (#1573)
    const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1'
    let iphoneProbeCalls = 0
    const iphoneBoot = await resolveBootAutoDetect({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true },
      memoryEnv: { touch: 5, shortSide: 440, ua: iphoneUa, hasUaData: false },
      display: { cssWidth: 440, cssHeight: 956, dpr: 2, refreshHz: 120 },
      storage: memStorage(),
      query: q,
      isWebdriver: false,
      isHidden: false,
      nowMs: () => 30_000,
      probe: async () => { iphoneProbeCalls++; return { rates: { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, rawMarchMpMs: 1.0, rawBwMpMs: 0.2, wallMs: 60, marchBatches: 3, bwBatches: 3 } },
    })
    assert.equal(iphoneProbeCalls, 1, 'cold iPhone WebKit boot runs the live GPU micro-probe (#1573)')
    assert.equal(iphoneBoot.probed, true)
    assert.equal(iphoneBoot.rates.source, 'probe')
    assert.equal(globalThis.__vwBoot.reason, 'cost-model', '__vwBoot uses measured cost-model on iPhone (#1573)')
    assert.equal(globalThis.__vwBoot.tier, 'med')
    assert.equal(globalThis.__vwBoot.probed, true)
    assert.equal(iphoneBoot.memoryTier, 'constrained')
    assert.equal(iphoneBoot.budgetTier, 'phone')
    assert.equal(iphoneBoot.qualityTier, 'med', 'flagship iPhone GPU must select med instead of being bundled into min (#1573)')
    assert.equal(iphoneBoot.decision.reason, 'cost-model')
    // Older/slower iPhone (measured marchMpMs=4.0) still drops cleanly to `min` via cost-model
    const slowIphoneBoot = await resolveBootAutoDetect({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true },
      memoryEnv: { touch: 5, shortSide: 375, ua: iphoneUa, hasUaData: false },
      display: { cssWidth: 375, cssHeight: 812, dpr: 2, refreshHz: 60 },
      storage: memStorage(),
      query: q,
      isWebdriver: false,
      isHidden: false,
      nowMs: () => 31_000,
      probe: async () => ({ rates: { marchMpMs: 4.0, bwMpMs: 2.2, source: 'probe' }, rawMarchMpMs: 5.0, rawBwMpMs: 1.0, wallMs: 70, marchBatches: 3, bwBatches: 3 }),
    })
    assert.equal(slowIphoneBoot.qualityTier, 'min', 'slow mobile GPU drops to min via measured probe')
    assert.equal(slowIphoneBoot.memoryTier, 'constrained')
    assert.equal(slowIphoneBoot.budgetTier, 'phone')
    console.log('  ok  resolveBootAutoDetect caches probe rates, skips on webdriver/hidden, gates large memory, and decouples flagship iPhone GPU tier from 2 GB memory cap (#1573)')
  }

  // 2. Manual Auto-detect works explicitly, while resize, refresh, and settler NEVER call applyAutoTier or flash popups mid-gameplay (#1273)
  {
    const store = memStorage()
    const events = []
    const applied = []
    const notices = []
    let locked30Calls = 0
    let autoDetected = true
    let curDisplay = { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 }
    const hints = { vendor: 'nvidia', architecture: 'ampere', description: 'RTX 3060', canF16: true, hasCompute: true }
    const fp = hardwareFingerprint(hints)
    writeAutoDetectCache(store, fp, { marchMpMs: 0.48, bwMpMs: 0.26, source: 'probe' }, 1000)

    let releaseProbe
    const ctrl = createAutoDetectController({
      gpu: fakeGpu(() => events.push('drain')),
      adapterHints: hints,
      memoryTier: 'standard',
      fingerprint: fp,
      initialRates: { marchMpMs: 0.48, bwMpMs: 0.26, source: 'probe' },
      initialDisplay: curDisplay,
      storage: store,
      probe: async () => {
        events.push('probe')
        await new Promise((r) => { releaseProbe = r })
        return { rates: { marchMpMs: 0.48, bwMpMs: 0.26, source: 'probe' }, rawMarchMpMs: 0.6, rawBwMpMs: 0.117, wallMs: 140, marchBatches: 5, bwBatches: 5, noisy: false }
      },
      getDisplay: () => curDisplay,
      isAutoDetected: () => autoDetected,
      isHidden: () => false,
      isLost: () => false,
      setPaused: (p) => events.push(p ? 'pause' : 'resume'),
      applyAutoTier: (t, reason) => applied.push(`${reason}:${t}`),
      applyLock30: () => { locked30Calls++ },
      notify: (msg) => notices.push(msg),
      nowMs: () => 5000,
    })

    // Re-entrant double click deduplicates to one probe run (explicit user action is still allowed)
    const p1 = ctrl.runManualAutoDetect()
    const p2 = ctrl.runManualAutoDetect()
    assert.equal(p1, p2)
    assert.equal(ctrl.testing, true)
    await new Promise((r) => setTimeout(r, 0))
    releaseProbe()
    const tier = await p1
    assert.equal(tier, 'high')
    assert.equal(ctrl.testing, false)
    assert.deepEqual(events, ['pause', 'drain', 'probe', 'resume'])
    assert.deepEqual(applied, ['manual-probe:high'])

    // Resize 1080p -> 4K updates recommendedTier in 0 ms WITHOUT calling applyAutoTier or freezing gameplay (#1273)
    curDisplay = { cssWidth: 3840, cssHeight: 2160, dpr: 1, refreshHz: 60 }
    assert.equal(ctrl.onViewportChanged(curDisplay), null)
    assert.equal(ctrl.recommendedTier, 'med')
    assert.deepEqual(applied, ['manual-probe:high'], 'viewport resize must never call applyAutoTier mid-gameplay')

    // Refresh meter flips known at 144 Hz -> updates recommendedTier once in 0 ms WITHOUT calling applyAutoTier (#1273)
    curDisplay = { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 144 }
    assert.equal(ctrl.onRefreshKnown(144), null)
    assert.equal(ctrl.recommendedTier, 'high')
    assert.equal(ctrl.onRefreshKnown(144), null)
    assert.deepEqual(applied, ['manual-probe:high'], 'refresh discovery must never call applyAutoTier mid-gameplay')

    // Closed-loop settler engages silent zero-stutter locked30, NEVER calls applyAutoTier, NEVER notifies, and never poisons 30-day cache!
    const cacheBefore = store.getItem(AUTODETECT_STORAGE_KEY)
    for (let i = 0; i < 100; i++) {
      assert.equal(ctrl.tickSettler({
        dtMs: 100,
        eligible: true,
        tier: 'high',
        driving: true,
        scale: 0.35,
        floor: 0.35,
        shed: 3,
        clocked: true,
        totalGpuMs: 22.0,
        budgetMs: 16.67,
        lateShare: 0.50,
        workCpuMs: 3.0,
        canLock30: true,
      }), null)
    }
    assert.equal(locked30Calls, 1, 'settler engages zero-stutter 30 fps pacer lock on sustained GPU exhaustion')
    assert.deepEqual(applied, ['manual-probe:high'], 'settler must never call applyAutoTier mid-gameplay (#1273)')
    assert.deepEqual(notices, [], 'automatic adjustments must be completely silent (zero popups, #1273)')
    assert.equal(store.getItem(AUTODETECT_STORAGE_KEY), cacheBefore, 'settler must never poison the 30-day GPU cache')

    autoDetected = false
    assert.equal(ctrl.onViewportChanged({ cssWidth: 1280, cssHeight: 720, dpr: 1, refreshHz: 60 }), null)
    console.log('  ok  createAutoDetectController allows explicit manual probe while strictly forbidding live tier changes and popups (#1273)')
  }

  // 3. Silent locked-30 telemetry on sustained GPU exhaustion and catastrophic overload (#1273)
  {
    const notices = []
    const applied = []
    const tele = []
    let locked30Calls = 0
    const ctrl = createAutoDetectController({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
      memoryTier: 'standard',
      fingerprint: 'uhd-test',
      initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
      initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
      storage: memStorage(),
      probe: async () => null,
      getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
      isAutoDetected: () => true,
      isHidden: () => false,
      isLost: () => false,
      setPaused: () => {},
      applyAutoTier: (t, reason) => { applied.push(`${reason}:${t}`) },
      applyLock30: () => { locked30Calls++ },
      notify: (msg) => notices.push(msg),
      telemetry: (event, data) => tele.push({ event, data }),
      settlerConfig: { warmupMs: 100, floorDwellMs: 200, cooldownMs: 100 },
    })

    const sample = {
      dtMs: 100, eligible: true, tier: 'high', driving: true, scale: 0.5, floor: 0.5,
      shed: 4, clocked: true, totalGpuMs: 22, budgetMs: 16.67, lateShare: 0.5, workCpuMs: 4, whole: true, canLock30: true,
    }
    for (let i = 0; i < 10; i++) assert.equal(ctrl.tickSettler(sample), null)
    assert.equal(locked30Calls, 1)
    assert.deepEqual(applied, [], 'no tier rebuild ever runs during gameplay')
    assert.deepEqual(notices, [], 'no toast notification is shown on silent live lock')
    assert.ok(tele.some((e) => e.event === 'auto_rate_locked' && e.data.rate === 30))

    // Catastrophic overload in Auto mode also locks 30 silently without touching applyAutoTier or notices.
    const catApplied = []
    const catNotices = []
    let catLocks = 0
    const catCtrl = createAutoDetectController({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
      memoryTier: 'standard', fingerprint: 'uhd-cat',
      initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
      initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
      storage: memStorage(), probe: async () => null,
      getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
      isAutoDetected: () => true, isHidden: () => false, isLost: () => false, setPaused: () => {},
      applyAutoTier: (t, reason) => { catApplied.push(`${reason}:${t}`) },
      applyLock30: () => { catLocks++ },
      notify: (msg) => catNotices.push(msg),
    })
    for (let i = 0; i < 12; i++) {
      assert.equal(catCtrl.tickSettler({
        dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67,
        shed: 7, clocked: true, totalGpuMs: 85, budgetMs: 16.67, lateShare: 0.9, workCpuMs: 4, whole: true, canLock30: true,
      }), null)
    }
    assert.equal(catLocks, 1)
    assert.deepEqual(catApplied, [])
    assert.deepEqual(catNotices, [])

    // Manual preset (isAutoDetected() === false): NEVER silently force 30 fps lock even under sustained exhaustion or catastrophic overload.
    let manualLocks = 0
    const manualTele = []
    const manualCtrl = createAutoDetectController({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
      memoryTier: 'standard', fingerprint: 'uhd-manual',
      initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
      initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
      storage: memStorage(), probe: async () => null,
      getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
      isAutoDetected: () => false, isHidden: () => false, isLost: () => false, setPaused: () => {},
      applyAutoTier: () => {},
      applyLock30: () => { manualLocks++ },
      telemetry: (event, data) => manualTele.push({ event, data }),
      settlerConfig: { warmupMs: 100, floorDwellMs: 200, cooldownMs: 100 },
    })
    for (let i = 0; i < 15; i++) {
      assert.equal(manualCtrl.tickSettler(sample), null)
      assert.equal(manualCtrl.tickSettler({
        dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67,
        shed: 7, clocked: true, totalGpuMs: 85, budgetMs: 16.67, lateShare: 0.9, workCpuMs: 4, whole: true, canLock30: true,
      }), null)
    }
    assert.equal(manualLocks, 0, 'manual preset (auto === false) must never silently force 30 fps lock')
    assert.equal(manualCtrl.settler.locked30, false, 'manual preset settler must keep locked30 === false')
    assert.equal(manualTele.length, 0, 'manual preset must emit zero auto_rate_locked events')
    console.log('  ok  settler engages zero-stutter locked-30 silently in Auto mode only and never overrides manual presets (#1273)')
  }
})()

// A first visit gets the same tier every time on one machine (#943). Recorded on 2026-12-08 on an M1 Pro (Chrome, Metal,
// 1920x1080 window, 60 Hz), six and then eight first-visit boots of the same code, no other GPU work, no cached answer.
await (async () => {
  const hd = { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 60 }
  const ratesOf = (rawMarch, rawBw) => ({ marchMpMs: rawMarch / PROBE_MARCH_SCALE, bwMpMs: rawBw / PROBE_BW_SCALE, source: 'probe' })
  const tierOn = (rates, display = hd) => selectQualityTier(rates, display, 'standard', { hasCompute: true }).tier

  // What the probe read (ms per megapixel, fence time inside the reading): march 2.63 to 3.53, bw 0.14 to 0.22, and the
  // page that boot decided `min` ended on `med` after its refresh was known, because that look judged the display with the
  // canvas cap the `min` decision itself had set (a 720p canvas, a cheap `med`).
  const OLD_BOOTS = [[2.63, 0.14], [3.14, 0.18], [3.22, 0.22], [3.14, 0.16], [3.53, 0.18], [3.10, 0.20]]
  // After the fence is taken off and the GPU's clock has ramped up: march 1.75 to 1.99, bw 0.09 to 0.10 (medians of five).
  const NEW_BOOTS = [[1.82, 0.09], [1.76, 0.09], [1.77, 0.09], [1.80, 0.10], [1.76, 0.09], [1.99, 0.09], [1.79, 0.09], [1.75, 0.09], [1.94, 0.10], [1.86, 0.10], [1.84, 0.10]]

  check('one machine: every recorded boot reading, and readings 4% either side of them, select one tier', () => {
    for (const set of [OLD_BOOTS, NEW_BOOTS]) {
      const tiers = new Set()
      for (const [m, b] of set) for (const k of [0.96, 1, 1.04]) tiers.add(tierOn(ratesOf(m * k, b * k)))
      assert.equal(tiers.size, 1, `the recorded readings picked ${[...tiers].join(' and ')}`)
    }
    // The edge itself: this machine's `med` costs 12.8 to 14.4 ms against a 13.3 ms budget, so none of them is given `med`.
    for (const [m, b] of NEW_BOOTS) assert.equal(tierOn(ratesOf(m, b)), 'min')
  })

  check('a look after boot judges the display the boot did: the canvas cap the min decision set cannot raise the tier', () => {
    const hints = { vendor: 'apple', architecture: 'metal-3', description: 'Apple M1 Pro', canF16: true, hasCompute: true }
    const rates = ratesOf(1.80, 0.09)
    const applied = []
    // `currentDisplayHints` in graphics-settings.ts: the budget tier's caps ride along (`igpu`: 1280x720, a 0.75 scale).
    const capped = { ...hd, budgetMaxCanvasPixels: 921_600, budgetMaxRenderScale: 0.75 }
    assert.deepEqual(tierDisplay(capped), hd)
    const ctrl = createAutoDetectController({
      gpu: { device: { lost: new Promise(() => {}), queue: {} } },
      adapterHints: hints, memoryTier: 'standard', fingerprint: hardwareFingerprint(hints),
      initialRates: rates, initialDisplay: hd, storage: memStorage(), probe: async () => null,
      getDisplay: () => capped, isAutoDetected: () => true, isHidden: () => false, isLost: () => false,
      setPaused: () => {}, applyAutoTier: (t, reason) => applied.push(`${reason}:${t}`), nowMs: () => 1,
    })
    const boot = tierOn(rates)
    assert.equal(boot, 'min')
    assert.equal(ctrl.onRefreshKnown(60), null, 'refresh discovery never auto-applies a tier live (#1273)')
    assert.equal(ctrl.recommendedTier, boot, 'the refresh look kept the boot tier')
    assert.equal(ctrl.onViewportChanged({ ...capped, cssWidth: 3440, cssHeight: 1440 }), null)
    assert.equal(ctrl.recommendedTier, 'min')
    assert.deepEqual(applied, [])
  })

  check('summarize keeps the lower quartile and calls a spread over the limit noisy', () => {
    assert.equal(summarize([1.8, 1.8, 1.8, 1.8, 1.8]).noisy, false)
    assert.equal(summarize([1.8, 1.8, 2.8, 3.0, 3.2]).noisy, true)
    assert.equal(summarize([1.8, 1.8]).noisy, true, 'two batches are not a reading')
    assert.equal(summarize([1.8, 1.9, 1.85, 1.8, 2.0]).value, 1.8)
    assert.ok(NOISY_SPREAD > 0.05 && NOISY_SPREAD < 0.5)
  })

  // The probe itself, on a virtual GPU with a virtual clock: a clock that ramps up from 3.5x cost, a fence that costs a
  // millisecond and more on a bad turn, and noise that only adds time (a busy GPU), from a seeded generator.
  const MARCH_MS_MP = 2.9, BW_MS_MP = 0.098, MARCH_MP = 0.147456, BW_MP = 0.2304
  function virtualGpu(seed, { fence = 1.0, jitter = 0.35, busy = 0 } = {}) {
    let s = seed >>> 0
    const rand = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 }
    let t = 0, busyUntil = 0
    const born = () => t
    const lost = new Promise(() => {})
    const obj = (extra = {}) => ({ destroy() {}, createView: () => ({}), getBindGroupLayout: () => ({}), ...extra })
    const kindOf = (label) => (label ?? '').includes('march') ? 'march' : (label ?? '').includes('probe-bw') && !(label ?? '').includes('init') ? 'bw' : 'init'
    let first = -1
    const encoder = () => {
      const work = []
      let kind = 'init', n = 0
      const pass = () => ({
        setPipeline(p) { kind = kindOf(p.label) },
        setBindGroup() {}, setViewport() {},
        draw() { n++ }, dispatchWorkgroups() { n++ },
        end() { work.push({ kind, n }); n = 0 },
      })
      return { beginRenderPass: pass, beginComputePass: pass, copyTextureToBuffer() {}, finish: () => work }
    }
    const device = {
      lost,
      createShaderModule: () => ({}),
      createComputePipelineAsync: async (d) => obj({ label: d.label }),
      createRenderPipelineAsync: async (d) => obj({ label: d.label }),
      createBuffer: () => obj({
        async mapAsync() {
          t = Math.max(t, busyUntil)
          t += fence * (1 + jitter * rand() * rand()) + (busy && rand() < busy ? 4 + 12 * rand() : 0)
        },
        getMappedRange: () => new ArrayBuffer(4), unmap() {},
      }),
      createTexture: () => obj(),
      createBindGroup: () => ({}),
      createCommandEncoder: encoder,
      queue: {
        writeBuffer() {},
        submit(lists) {
          for (const work of lists) for (const w of work) {
            if (first < 0) first = t
            if (w.kind === 'init') { busyUntil = Math.max(busyUntil, t) + 1; continue }
            const ramp = 1 + 2.5 * Math.exp(-(t - first) / 18) // cold: 3.5x, settled in about fifty ms (the M1 Pro's warm-up batches read 6.4 -> 1.9)
            const per = w.kind === 'march' ? MARCH_MS_MP * MARCH_MP : BW_MS_MP * BW_MP
            const noise = 1 + (busy ? busy * 2 * rand() * rand() : 0.02 * rand())
            busyUntil = Math.max(busyUntil, t) + w.n * per * ramp * noise
          }
        },
      },
    }
    return { gpu: { device, sceneFormat: 'rgba16float', canF16: false }, now: () => t, born }
  }
  const g = globalThis
  g.GPUMapMode = { READ: 1 }
  g.GPUBufferUsage = { STORAGE: 1, UNIFORM: 2, COPY_DST: 4, MAP_READ: 8 }
  g.GPUTextureUsage = { RENDER_ATTACHMENT: 1, COPY_SRC: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 }

  await (async () => {
    const tiers = new Set(), marchRaw = [], bwRaw = [], walls = []
    for (let seed = 1; seed <= 24; seed++) {
      const v = virtualGpu(seed * 7919, { fence: 0.8 + (seed % 5) * 0.25 })
      const r = await probeGpuCapacity(v.gpu, { budgetMs: 180, batches: 5, now: v.now })
      assert.ok(r, `seed ${seed}: the probe returned nothing`)
      tiers.add(tierOn(r.rates)); marchRaw.push(r.rawMarchMpMs); bwRaw.push(r.rawBwMpMs); walls.push(r.wallMs)
    }
    const near = (x, want, tol) => Math.abs(x - want) <= tol * want
    assert.ok(marchRaw.every((x) => near(x, MARCH_MS_MP, 0.10)), `march readings off the true ${MARCH_MS_MP} ms/MP: ${marchRaw.map((x) => x.toFixed(2))}`)
    assert.ok(bwRaw.every((x) => near(x, BW_MS_MP, 0.15)), `bw readings off the true ${BW_MS_MP} ms/MP (the fence read as work?): ${bwRaw.map((x) => x.toFixed(3))}`)
    assert.equal(tiers.size, 1, `24 first visits to one virtual GPU picked ${[...tiers].join(' and ')}`)
    assert.ok(Math.max(...walls) < 330, `the probe took ${Math.max(...walls)} ms of virtual time`)
    console.log(`  ok  the probe on a virtual GPU (cold clock, 0.8 to 1.8 ms fence): 24 first visits, raw march ${Math.min(...marchRaw).toFixed(2)}-${Math.max(...marchRaw).toFixed(2)} (true ${MARCH_MS_MP}), bw ${Math.min(...bwRaw).toFixed(3)}-${Math.max(...bwRaw).toFixed(3)} (true ${BW_MS_MP}), one tier (${[...tiers]}), at most ${Math.max(...walls)} ms`)
  })()

  await (async () => {
    // A busy GPU (another page drawing): readings may rise but are called noisy, and a noisy reading is not kept for 30 days.
    let noisy = 0
    for (let seed = 1; seed <= 12; seed++) {
      const v = virtualGpu(seed * 104729, { fence: 1.2, busy: 0.7 })
      const r = await probeGpuCapacity(v.gpu, { budgetMs: 180, batches: 5, now: v.now })
      assert.ok(r)
      if (r.noisy) noisy++
    }
    assert.ok(noisy >= 6, `a GPU busy half the time was called noisy in only ${noisy} of 12 probes`)
    const store = memStorage()
    const hints = { vendor: 'apple', architecture: 'metal-3', description: 'Apple M1 Pro', canF16: true, hasCompute: true }
    const boot = await resolveBootAutoDetect({
      gpu: { device: { lost: new Promise(() => {}), queue: {} } }, adapterHints: hints,
      memoryEnv: { touch: 0, shortSide: 1080, ua: 'Mozilla/5.0 (Macintosh) Chrome/140', hasUaData: true, hardwareConcurrency: 10, maxBufferSize: 4 * (1 << 30) },
      display: hd, storage: store, query: new URLSearchParams(''), isWebdriver: false, isHidden: false, nowMs: () => 1000,
      probe: async () => ({ rates: ratesOf(9, 0.5), rawMarchMpMs: 9, rawBwMpMs: 0.5, wallMs: 150, marchBatches: 5, bwBatches: 5, noisy: true }),
    })
    assert.equal(boot.probed, true)
    assert.equal(store.getItem(AUTODETECT_STORAGE_KEY), null, 'a noisy probe is used for this visit only')
    console.log(`  ok  a busy GPU's probe is called noisy (${noisy} of 12) and is not kept in the 30-day cache`)
  })()

  await (async () => {
    // #1704 regression: 1 ms quantized performance.now() (iOS/iPadOS Safari WebKit) must neither floor fenceMs to 0 ms
    // nor inflate probe rates into misclassifying an M2 10-core iPad Pro (1366x992 @2x, constrained) as 'min'.
    const ipadM2 = { cssWidth: 1366, cssHeight: 992, dpr: 2, refreshHz: 120 }
    const tiers = new Set(), fences = [], marchRaw = [], bwRaw = []
    for (let seed = 1; seed <= 16; seed++) {
      const fence = 0.85 + (seed % 5) * 0.22
      const v = virtualGpu(seed * 65537, { fence })
      const quantizedNow = () => Math.floor(v.now())
      const r = await probeGpuCapacity(v.gpu, { budgetMs: 180, batches: 5, now: quantizedNow })
      assert.ok(r, `quantized seed ${seed}: probe returned null`)
      assert.ok(r.fenceMs >= 0.5, `quantized seed ${seed}: paired fence must not floor to 0 ms (got ${r.fenceMs} ms for true ${fence.toFixed(2)} ms)`)
      const m2LikeRates = { marchMpMs: r.rates.marchMpMs * 0.72, bwMpMs: r.rates.bwMpMs, source: 'probe' }
      tiers.add(selectQualityTier(m2LikeRates, ipadM2, 'constrained', { isAppleMobileWebKit: true }).tier)
      fences.push(r.fenceMs); marchRaw.push(r.rawMarchMpMs); bwRaw.push(r.rawBwMpMs)
    }
    assert.ok(marchRaw.every((x) => Math.abs(x - MARCH_MS_MP) <= 0.15 * MARCH_MS_MP), `quantized march drifted: ${marchRaw.map((x) => x.toFixed(2))}`)
    assert.ok(bwRaw.every((x) => Math.abs(x - BW_MS_MP) <= 0.22 * BW_MS_MP), `quantized bw drifted: ${bwRaw.map((x) => x.toFixed(3))}`)
    assert.deepEqual([...tiers], ['med'], `quantized 1 ms Safari clock must classify M2 iPad Pro as med (got ${[...tiers]})`)
    console.log(`  ok  1 ms quantized Safari/iPadOS clock (#1704): 16 seeds, fence ${Math.min(...fences).toFixed(2)}-${Math.max(...fences).toFixed(2)} ms, march ${Math.min(...marchRaw).toFixed(2)}-${Math.max(...marchRaw).toFixed(2)}, bw ${Math.min(...bwRaw).toFixed(3)}-${Math.max(...bwRaw).toFixed(3)}, tier=med`)
  })()
})()

console.log('auto-detect: all checks passed')
