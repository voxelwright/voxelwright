// Pure Node checks for hardware-, display-, and runtime-aware auto-detection (engine/page/auto-detect.ts).
//
//   node engine/test/auto-detect.mjs
import assert from 'node:assert/strict'
import {
  AUTODETECT_STORAGE_KEY,
  AUTODETECT_TTL_MS,
  BENCH_VERSION,
  CONSTRAINED_MAX_CANVAS_PIXELS,
  clearAutoDetectCache,
  createAutoSettler,
  effectiveDisplayPixels,
  hardwareFingerprint,
  isAppleMobileWebKit,
  isTouchOnlyInput,
  memoryTierOf,
  memoryTierToBudgetTier,
  predictTierFrameMs,
  priorRatesFor,
  readAutoDetectCache,
  selectQualityTier,
  shouldReevalOnResize,
  targetFrameMs,
  writeAutoDetectCache,
} from '../page/auto-detect.ts'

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

check('effectiveDisplayPixels clamps dpr to 2 and caps constrained iPad Pro G-buffers to 1080p', () => {
  // iPhone dpr=3 clamped to dpr=2 (matches main.ts:448)
  const iphonePx = effectiveDisplayPixels({ cssWidth: 440, cssHeight: 956, dpr: 3 }, 'med', 'constrained')
  assert.equal(iphonePx, (440 * 2) * (956 * 2))
  // 13" iPad Pro 1376x1032 at dpr=2 (5.68 MP) capped to 2,073,600 px on constrained memory
  const ipadPx = effectiveDisplayPixels({ cssWidth: 1376, cssHeight: 1032, dpr: 2 }, 'med', 'constrained')
  assert.equal(ipadPx, CONSTRAINED_MAX_CANVAS_PIXELS)
  // Min quality caps desktop 4K to 921,600 px (720p)
  const min4k = effectiveDisplayPixels({ cssWidth: 3840, cssHeight: 2160, dpr: 1 }, 'min', 'standard')
  assert.equal(min4k, 921_600)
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

  // Mid-range discrete desktop GPU (RTX 3060 / 4060 class, marchMpMs=0.52, bwMpMs=0.28):
  // High at 1080p, steps down to Med at 1440p and 4K!
  const midDesktop = { marchMpMs: 0.52, bwMpMs: 0.28, source: 'probe' }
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

  // Fast mobile chip (iPhone 17 Pro Max, constrained memory) -> Med (jetsam-safe cap), never Ultra
  const fastPhone = { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }
  assert.equal(selectQualityTier(fastPhone, iphone, 'constrained').tier, 'med')
  // Slow/older mobile or throttled iPad (marchMpMs=4.5, bwMpMs=2.6) -> Min
  const slowMobile = { marchMpMs: 4.5, bwMpMs: 2.6, source: 'probe' }
  assert.equal(selectQualityTier(slowMobile, ipad, 'constrained').tier, 'min')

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

check('AutoSettler catches #841 0.35 muddy limbo, respects CPU-bound & eligibility, never upshifts, and caps downshifts', () => {
  const settler = createAutoSettler()
  const base = {
    dtMs: 100,
    eligible: true,
    tier: 'high',
    driving: true,
    scale: 0.40, // muddy < 0.50 limbo while floor is 0.35 and shed is 0!
    floor: 0.35,
    shed: 0,
    clocked: true,
    totalGpuMs: 14.0,
    budgetMs: 16.67,
    lateShare: 0.05,
    workCpuMs: 4.0,
  }

  // Ineligible frames (landing / calm / podium / compiling) never accumulate
  for (let i = 0; i < 100; i++) assert.equal(settler.update({ ...base, eligible: false }), null)
  // CPU-bound frames never downshift GPU quality
  for (let i = 0; i < 120; i++) assert.equal(settler.update({ ...base, workCpuMs: 13.0 }), null)

  // Real GPU-bound muddy 0.40 limbo: warmup (3.5s) + dwell (4.5s) = 8.0s -> downshifts high -> med
  let shifted = null
  for (let i = 0; i < 90 && !shifted; i++) shifted = settler.update(base)
  assert.equal(shifted, 'med')
  assert.equal(settler.downshifts, 1)

  // During 5s cooldown, even floor exhaustion does not double-drop
  for (let i = 0; i < 45; i++) {
    assert.equal(settler.update({ ...base, tier: 'med', scale: 0.50, floor: 0.50, shed: 3, lateShare: 0.6 }), null)
  }

  // Unclocked (iOS Safari) floor exhaustion with lateShare > 0.35 -> steps med -> min
  shifted = null
  for (let i = 0; i < 60 && !shifted; i++) {
    shifted = settler.update({ ...base, tier: 'med', clocked: false, scale: 0.50, floor: 0.50, shed: 0, lateShare: 0.50 })
  }
  assert.equal(shifted, 'min')
  assert.equal(settler.downshifts, 2)

  // Session cap (max 2 downshifts) prevents further shifts even if hypothetically called on 'high'
  for (let i = 0; i < 100; i++) assert.equal(settler.update({ ...base, tier: 'high', scale: 0.35, shed: 5 }), null)

  // Reset restores fresh budget (manual Settings Auto-detect click)
  settler.reset()
  assert.equal(settler.downshifts, 0)
})

console.log('auto-detect: all checks passed')
