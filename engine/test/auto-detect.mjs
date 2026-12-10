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

check('effectiveDisplayPixels clamps dpr to 2 and caps constrained iPad Pro G-buffers to 1080p', () => {
  // iPhone dpr=3 clamped to dpr=2 (matches main.ts:448)
  const iphonePx = effectiveDisplayPixels({ cssWidth: 440, cssHeight: 956, dpr: 3 }, 'med', 'constrained')
  assert.equal(iphonePx, (440 * 2) * (956 * 2))
  // 13" iPad Pro 1376x1032 at dpr=2 (5.68 MP) capped to 2,073,600 px on constrained memory
  const ipadPx = effectiveDisplayPixels({ cssWidth: 1376, cssHeight: 1032, dpr: 2 }, 'med', 'constrained')
  assert.equal(ipadPx, CONSTRAINED_MAX_CANVAS_PIXELS)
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

  // A third step is allowed (Ultra may come down to Min, #941); the session cap (3) stops a fourth
  shifted = null
  for (let i = 0; i < 200 && !shifted; i++) shifted = settler.update({ ...base, tier: 'high', scale: 0.35, shed: 5 })
  assert.equal(shifted, 'med')
  assert.equal(settler.downshifts, 3)
  for (let i = 0; i < 200; i++) assert.equal(settler.update({ ...base, tier: 'high', scale: 0.35, shed: 5 }), null)

  // Reset restores fresh budget (manual Settings Auto-detect click)
  settler.reset()
  assert.equal(settler.downshifts, 0)

  // Interval-steered GPU (!whole) running smoothly (including an occasional single late frame where lateShare=0.10 < 0.35)
  // gets 11s dwell below 0.50 so a single spike + governor dropHold/probeDwell (up to 10s) does not falsely drop med -> min
  // (#957), while sustained >11s limbo (or >=35% late frames) still drops.
  const smoothInterval = createAutoSettler()
  const smoothSample = { ...base, tier: 'med', scale: 0.45, floor: 0.35, shed: 0, whole: false, lateShare: 0.0, totalGpuMs: 5.5 }
  for (let i = 0; i < 35; i++) assert.equal(smoothInterval.update(smoothSample), null) // 3.5s warmup
  for (let i = 0; i < 95; i++) {
    const ls = i === 60 ? 0.10 : 0.0 // single late frame at 6s must not snap dwell to 4.5s
    assert.equal(smoothInterval.update({ ...smoothSample, lateShare: ls }), null)
  }
  let lateShifted = null
  for (let i = 0; i < 25 && !lateShifted; i++) lateShifted = smoothInterval.update(smoothSample) // crosses 11.0s -> drops
  assert.equal(lateShifted, 'min')
})

check('AutoSettler (#941): a lock the governor took is exhaustion wherever the scale climbed, and frames that are not play pause the count', () => {
  const play = {
    dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67, shed: 7, clocked: true,
    totalGpuMs: 22.8, budgetMs: 16.67, lateShare: 0.1, workCpuMs: 5, given: false, whole: true,
  }
  // Under a lock the picture is given back above the floor (scale 0.9, nothing shed, the cost under the lock's frame):
  // by the old test nothing was exhausted, so a chosen Ultra that only holds 30 was never lowered.
  const locked = { ...play, scale: 0.9, shed: 0, totalGpuMs: 20, budgetMs: 33.3, given: true }
  const old = createAutoSettler()
  let shifted = null
  for (let i = 0; i < 200 && !shifted; i++) shifted = old.update({ ...locked, given: false })
  assert.equal(shifted, null, 'without `given` a lock above the floor reads as fitting')
  const settler = createAutoSettler()
  for (let i = 0; i < 200 && !shifted; i++) shifted = settler.update(locked)
  assert.equal(shifted, 'high')
  // A chase whose world goes stale for a frame now and then: 2 s exhausted, a stale frame, 2 s more is a dwell.
  const s2 = createAutoSettler()
  for (let i = 0; i < 35; i++) s2.update(play) // the warm-up
  for (let i = 0; i < 20; i++) assert.equal(s2.update(play), null)
  assert.ok(s2.floorMs >= 1900, `counted ${s2.floorMs} ms`)
  assert.equal(s2.update({ ...play, eligible: false }), null)
  assert.ok(s2.floorMs >= 1900, 'an ineligible frame keeps what was counted')
  shifted = null
  for (let i = 0; i < 20 && !shifted; i++) shifted = s2.update(play)
  assert.equal(shifted, 'high')
  // On late intervals alone (a phone) the same ineligible frame clears it.
  const s4 = createAutoSettler(), phone = { ...play, whole: false, clocked: false }
  for (let i = 0; i < 55; i++) s4.update(phone)
  assert.ok(s4.floorMs >= 1900)
  s4.update({ ...phone, eligible: false })
  assert.equal(s4.floorMs, 0)
  // A Steam Deck at Ultra: the thread works 11 ms of 16.7 (over the CPU-bound share) but the GPU takes 22.8, longer:
  // fewer pixels buy the rate, so it is not the thread's. A thread longer than the GPU still is.
  const deck = createAutoSettler()
  shifted = null
  for (let i = 0; i < 200 && !shifted; i++) shifted = deck.update({ ...play, workCpuMs: 11 })
  assert.equal(shifted, 'high')
  // A partial clock (not the whole cost) is no proof the GPU is the longer pole: the thread's share still decides.
  const partial = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(partial.update({ ...play, workCpuMs: 11, whole: false }), null)
  // Another tier starts its dwell from nothing: 3.4 s of Ultra, a pause, then High is not lowered at its first frame.
  const swap = createAutoSettler()
  for (let i = 0; i < 35; i++) swap.update(play)
  for (let i = 0; i < 34; i++) swap.update(play)
  swap.update({ ...play, eligible: false })
  assert.equal(swap.update({ ...play, tier: 'high' }), null)
  assert.ok(swap.floorMs <= 100, `the new tier's dwell starts over (${swap.floorMs} ms)`)
  const thread = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(thread.update({ ...play, workCpuMs: 12, totalGpuMs: 11.5 }), null)
  assert.ok(thread.cpuBoundMs > 10_000 && thread.exhaustedMs === 0)
  // Min has nowhere lower to go: without `canLock30`, returns null and does not lock.
  const s3 = createAutoSettler()
  for (let i = 0; i < 200; i++) assert.equal(s3.update({ ...locked, tier: 'min' }), null)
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

  // Severe over-budget (>2x whole GPU budget, or >45% late at Ultra unclocked) steps two tiers at once (#941).
  const sSevere = createAutoSettler()
  let jumped = null
  for (let i = 0; i < 80 && !jumped; i++) jumped = sSevere.update({ ...play, tier: 'ultra', totalGpuMs: 55 })
  assert.equal(jumped, 'med', 'severe whole-cost over-budget jumps ultra -> med')
  const sSevereHigh = createAutoSettler()
  let jumpedHigh = null
  for (let i = 0; i < 80 && !jumpedHigh; i++) jumpedHigh = sSevereHigh.update({ ...play, tier: 'high', totalGpuMs: 55 })
  assert.equal(jumpedHigh, 'min', 'severe whole-cost over-budget jumps high -> min')
  // Mild over-budget (20 ms vs 16.67 ms = 1.2x) still steps one tier (ultra -> high).
  const sMild = createAutoSettler()
  let gentle = null
  for (let i = 0; i < 80 && !gentle; i++) gentle = sMild.update({ ...play, tier: 'ultra', totalGpuMs: 20 })
  assert.equal(gentle, 'high', 'mild over-budget steps ultra -> high')
  // Unclocked phone at Ultra with >45% late jumps ultra -> med (disabling GI+ReSTIR); 40% late steps ultra -> high.
  const sPhoneSevere = createAutoSettler()
  let phoneJumped = null
  for (let i = 0; i < 80 && !phoneJumped; i++) {
    phoneJumped = sPhoneSevere.update({ ...play, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5, shed: 0, lateShare: 0.50 })
  }
  assert.equal(phoneJumped, 'med', 'severely late unclocked phone at ultra jumps directly to med')
  const sPhoneMild = createAutoSettler()
  let phoneGentle = null
  for (let i = 0; i < 80 && !phoneGentle; i++) {
    phoneGentle = sPhoneMild.update({ ...play, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5, shed: 0, lateShare: 0.40 })
  }
  assert.equal(phoneGentle, 'high', 'moderately late unclocked phone at ultra steps to high')

  // Catastrophic overload rescue (#941): saved Ultra on an iGPU (>3x whole GPU budget) jumps directly to detectedTier
  // (`min`) + immediate `locked30` in ~0.9 s without waiting for warmup or stepping through unplayable intermediate tiers.
  const sCat = createAutoSettler()
  let catNext = null
  for (let i = 0; i < 12 && !catNext; i++) {
    catNext = sCat.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 85, budgetMs: 16.67, canLock30: true,
      detectedTier: 'min', defaultLock30: true,
    })
  }
  assert.equal(catNext, 'min', 'catastrophic whole-cost overload rescues straight to detectedTier (min)')
  assert.equal(sCat.locked30, true, 'catastrophic rescue to min immediately engages locked30 when defaultLock30 is true')

  // Unclocked phone swapchain burst ([16.7, 16.7, 166.7] ms -> ~66.7 ms avg = 15 fps) also rescues straight to min + lock30.
  const sBurst = createAutoSettler()
  let burstNext = null
  const burstDts = [16.7, 16.7, 166.7]
  for (let i = 0; i < 30 && !burstNext; i++) {
    burstNext = sBurst.update({
      ...play, dtMs: burstDts[i % 3], tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 7, lateShare: 0.40, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    })
  }
  assert.equal(burstNext, 'min', 'unclocked swapchain-burst slideshow rescues straight to detectedTier (min)')
  assert.equal(sBurst.locked30, true)

  // Mild overload on a fast GPU (22 ms vs 16.67 ms = 1.3x) does NOT trigger catastrophic rescue even with detectedTier='min'.
  const sNotCat = createAutoSettler()
  for (let i = 0; i < 20; i++) {
    assert.equal(sNotCat.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 22, budgetMs: 16.67, canLock30: true,
      detectedTier: 'min', defaultLock30: true,
    }), null, '1.3x over-budget does not trigger catastrophic rescue before warmup')
  }

  // High-refresh display (240 Hz, budget = 4.17 ms): healthy 77 fps (13 ms GPU) or 80 fps unclocked must NOT trigger catastrophic rescue.
  const s240 = createAutoSettler()
  for (let i = 0; i < 20; i++) {
    assert.equal(s240.update({
      ...play, dtMs: 100, tier: 'ultra', totalGpuMs: 13, budgetMs: 1000 / 240, canLock30: true,
      detectedTier: 'high', defaultLock30: false,
    }), null, 'healthy 77 fps on 240 Hz must not trigger catastrophic rescue')
  }
  const s240Unclocked = createAutoSettler()
  for (let i = 0; i < 120; i++) {
    assert.equal(s240Unclocked.update({
      ...play, dtMs: 12.5, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.5, budgetMs: 1000 / 240, canLock30: true, detectedTier: 'high', defaultLock30: false,
    }), null, 'healthy 80 fps unclocked on 240 Hz must not trigger catastrophic rescue')
  }

  // Discontinuity spikes (>500 ms tab-switch/GC hitches) are ignored and never rescue a healthy 60 fps device to Min at 30 fps.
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
  let slowCatTier = null
  for (let i = 0; i < 12 && !slowCatTier; i++) {
    slowCatTier = sSlowCat.update({
      ...play, dtMs: 650, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.9, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    })
  }
  assert.equal(slowCatTier, 'min', 'sustained >500 ms overload must still trigger catastrophic rescue')
  assert.equal(sSlowCat.locked30, true)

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

  // Unclocked phone GPU stall with a 15 ms CPU spike inside a 200 ms stall + brief cold-shader pause still rescues cleanly,
  // while genuine CPU-bound overload (50 ms CPU inside 66.7 ms frames) does NOT trigger GPU rescue.
  const sPhoneSpike = createAutoSettler()
  let phoneSpikeTier = null
  const spikeBurstDts = [16.7, 16.7, 200]
  for (let i = 0; i < 18 && !phoneSpikeTier; i++) {
    if (i === 5) {
      // Brief cold-shader compile frame pauses without wiping accumulated catastrophic progress.
      sPhoneSpike.update({
        ...play, eligible: false, dtMs: 200, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
        shed: 0, lateShare: 0.5, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
      })
      continue
    }
    const dtMs = spikeBurstDts[i % 3]
    phoneSpikeTier = sPhoneSpike.update({
      ...play, dtMs, workCpuMs: dtMs > 100 ? 15.7 : 3, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.35, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    })
  }
  assert.equal(phoneSpikeTier, 'min', '15 ms CPU inside a 200 ms unclocked GPU stall must not wipe catastrophic rescue')
  assert.equal(sPhoneSpike.locked30, true)

  const sTrueCpu = createAutoSettler()
  for (let i = 0; i < 30; i++) {
    assert.equal(sTrueCpu.update({
      ...play, dtMs: 66.7, workCpuMs: 50, tier: 'ultra', whole: false, clocked: false, scale: 0.5, floor: 0.5,
      shed: 0, lateShare: 0.9, budgetMs: 16.67, canLock30: true, detectedTier: 'min', defaultLock30: true,
    }), null, 'genuine CPU-bound 15 fps frames must not trigger GPU catastrophic rescue')
  }
})

check('shouldDefaultTo30Fps boots slow integrated GPUs into locked 30 at min while keeping fast GPUs and XR at 60+', () => {
  const uw = { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }
  const uhd = priorRatesFor({ vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770' }, 'standard')
  assert.equal(shouldDefaultTo30Fps(uhd, uw, 'standard', 'min'), true)
  // Even on a warm/fast probe reading of Intel UHD 770, min still boots deterministically at 30 fps (#941).
  assert.equal(shouldDefaultTo30Fps({ marchMpMs: 4.0, bwMpMs: 1.8, source: 'probe' }, uw, 'standard', 'min'), true)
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
    console.log('  ok  resolveBootAutoDetect caches probe rates, skips on webdriver/hidden, and gates large memory on ultra')
  }

  // 2. Manual Auto-detect pauses frame loop, drains GPU queue, dedupes concurrent clicks, resumes on error, and settler never poisons cache
  {
    const store = memStorage()
    const events = []
    const applied = []
    const notices = []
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
      notify: (msg) => notices.push(msg),
      nowMs: () => 5000,
    })

    // Re-entrant double click deduplicates to one probe run
    const p1 = ctrl.runManualAutoDetect()
    const p2 = ctrl.runManualAutoDetect()
    assert.equal(p1, p2)
    assert.equal(ctrl.testing, true)
    // Wait a microtask for drain -> probe
    await new Promise((r) => setTimeout(r, 0))
    releaseProbe()
    const tier = await p1
    assert.equal(tier, 'high')
    assert.equal(ctrl.testing, false)
    assert.deepEqual(events, ['pause', 'drain', 'probe', 'resume'])
    assert.deepEqual(applied, ['manual-probe:high'])

    // Resize 1080p -> 4K re-evaluates in 0 ms from cached rates: high -> med
    curDisplay = { cssWidth: 3840, cssHeight: 2160, dpr: 1, refreshHz: 60 }
    assert.equal(ctrl.onViewportChanged(curDisplay), 'med')
    assert.equal(applied.at(-1), 'resize:med')

    // Refresh meter flips known at 144 Hz -> re-evaluates once in 0 ms
    curDisplay = { cssWidth: 1920, cssHeight: 1080, dpr: 1, refreshHz: 144 }
    assert.equal(ctrl.onRefreshKnown(144), 'high')
    assert.equal(ctrl.onRefreshKnown(144), null, 'refresh re-eval runs once')

    // Closed-loop settler downshift is session-only and does NOT overwrite the 30-day cached rates!
    const cacheBefore = store.getItem(AUTODETECT_STORAGE_KEY)
    let settled = null
    for (let i = 0; i < 90 && !settled; i++) {
      settled = ctrl.tickSettler({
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
        workCpuMs: 3.0,
      })
    }
    assert.equal(settled, 'med')
    assert.equal(notices.length, 1)
    assert.equal(store.getItem(AUTODETECT_STORAGE_KEY), cacheBefore, 'settler must never poison the 30-day GPU cache')

    // Manual tier selection stops resize re-evaluation
    autoDetected = false
    assert.equal(ctrl.onViewportChanged({ cssWidth: 1280, cssHeight: 720, dpr: 1, refreshHz: 60 }), null)
    console.log('  ok  createAutoDetectController pauses/drains on manual probe, re-evals on resize/refresh, and keeps settler session-only')
  }

  // 3. Settler defers "Adjusted graphics" until async GPU apply finishes, reports failed applies, and triggers locked-30 at min (#941)
  {
    const notices = []
    const tele = []
    let resolveApply = null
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
      isAutoDetected: () => false,
      isHidden: () => false,
      isLost: () => false,
      setPaused: () => {},
      applyAutoTier: () => new Promise((r) => { resolveApply = r }),
      applyLock30: () => { locked30Calls++ },
      notify: (msg) => notices.push(msg),
      telemetry: (event, data) => tele.push({ event, data }),
      settlerConfig: { warmupMs: 100, floorDwellMs: 200, cooldownMs: 100 },
    })

    const sample = {
      dtMs: 100, eligible: true, tier: 'high', driving: true, scale: 0.5, floor: 0.5,
      shed: 4, clocked: true, totalGpuMs: 22, budgetMs: 16.67, lateShare: 0.5, workCpuMs: 4, whole: true, canLock30: true,
    }
    let next = null
    for (let i = 0; i < 10 && !next; i++) next = ctrl.tickSettler(sample)
    assert.equal(next, 'med')
    assert.equal(notices.length, 0, 'notice must wait for async GPU apply to finish')
    // While async apply is in flight, tickSettler does not double-fire.
    assert.equal(ctrl.tickSettler({ ...sample, tier: 'med' }), null)
    resolveApply('ok')
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(notices, ['Adjusted graphics to Med for smoother play'])

    // Failed apply reports failure instead of success and does not emit auto_tier_settled.
    const settledBeforeFail = tele.filter((e) => e.event === 'auto_tier_settled').length
    next = null
    for (let i = 0; i < 10 && !next; i++) next = ctrl.tickSettler({ ...sample, tier: 'med' })
    assert.equal(next, 'min')
    assert.equal(notices.length, 1)
    resolveApply('failed')
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(notices.at(-1), 'Could not finish adjusting graphics to Min')
    assert.ok(tele.some((e) => e.event === 'auto_tier_settle_failed' && e.data.to === 'min'))
    assert.equal(tele.filter((e) => e.event === 'auto_tier_settled').length, settledBeforeFail, 'failed apply must not emit auto_tier_settled')

    // At min with canLock30: exhausts and triggers session-only locked 30.
    for (let i = 0; i < 10; i++) ctrl.tickSettler({ ...sample, tier: 'min', scale: 0.35, floor: 0.35, totalGpuMs: 26 })
    assert.equal(locked30Calls, 1)
    assert.equal(notices.at(-1), 'Locked to 30 fps for smoother play')
    assert.ok(tele.some((e) => e.event === 'auto_rate_locked' && e.data.rate === 30))

    // Catastrophic rescue through createAutoDetectController applies tier BEFORE applyLock30 so the lock survives, and notifies "(30 fps)".
    const catOrder = []
    const catNotices = []
    let resolveCat = null
    const catCtrl = createAutoDetectController({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
      memoryTier: 'standard', fingerprint: 'uhd-cat',
      initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
      initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
      storage: memStorage(), probe: async () => null,
      getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
      isAutoDetected: () => false, isHidden: () => false, isLost: () => false, setPaused: () => {},
      applyAutoTier: (t) => { catOrder.push(`tier:${t}`); return new Promise((r) => { resolveCat = r }) },
      applyLock30: () => { catOrder.push('lock30') },
      notify: (msg) => catNotices.push(msg),
    })
    let catTier = null
    for (let i = 0; i < 12 && !catTier; i++) {
      catTier = catCtrl.tickSettler({
        dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67,
        shed: 7, clocked: true, totalGpuMs: 85, budgetMs: 16.67, lateShare: 0.9, workCpuMs: 4, whole: true, canLock30: true,
      })
    }
    assert.equal(catTier, 'min')
    assert.deepEqual(catOrder, ['tier:min', 'lock30'], 'applyAutoTier must run before applyLock30 so lower() does not clear the 30 lock')
    resolveCat('ok')
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(catNotices, ['Adjusted graphics to Min (30 fps) for smoother play'])

    // If the player clears the 30 fps fallback (e.g. selects 60 fps limit) while tier apply is pending, completion omits "(30 fps)" and rate: 30.
    const clearedNotices = []
    const clearedTele = []
    let resolveCleared = null
    let sessionRate = null
    const clearedCtrl = createAutoDetectController({
      gpu: fakeGpu(),
      adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
      memoryTier: 'standard', fingerprint: 'uhd-cat-cleared',
      initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
      initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
      storage: memStorage(), probe: async () => null,
      getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
      isAutoDetected: () => false, isHidden: () => false, isLost: () => false, setPaused: () => {},
      applyAutoTier: () => new Promise((r) => { resolveCleared = r }),
      applyLock30: () => { sessionRate = 30 },
      getSessionRate: () => sessionRate,
      notify: (msg) => clearedNotices.push(msg),
      telemetry: (event, data) => clearedTele.push({ event, data }),
    })
    let clearedTier = null
    for (let i = 0; i < 12 && !clearedTier; i++) {
      clearedTier = clearedCtrl.tickSettler({
        dtMs: 100, eligible: true, tier: 'ultra', driving: true, scale: 0.67, floor: 0.67,
        shed: 7, clocked: true, totalGpuMs: 85, budgetMs: 16.67, lateShare: 0.9, workCpuMs: 4, whole: true, canLock30: true,
      })
    }
    assert.equal(clearedTier, 'min')
    assert.equal(sessionRate, 30)
    sessionRate = null // simulates choice.setLimit(60) while applyAutoTier is pending
    resolveCleared('ok')
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(clearedNotices, ['Adjusted graphics to Min for smoother play'])
    const settledEvt = clearedTele.find((e) => e.event === 'auto_tier_settled')
    assert.ok(settledEvt)
    assert.equal('rate' in settledEvt.data, false, 'stale rate: 30 must not be emitted once sessionRate was cleared')

    // Superseded, rejected, and synchronously throwing applies never flash "Adjusted graphics".
    for (const kind of ['superseded', 'reject', 'throw']) {
      const n2 = [], t2 = []
      const c2 = createAutoDetectController({
        gpu: fakeGpu(),
        adapterHints: { vendor: 'intel', architecture: 'gen-12lp', description: 'Intel UHD Graphics 770', canF16: true, hasCompute: true },
        memoryTier: 'standard', fingerprint: `uhd-${kind}`,
        initialRates: { marchMpMs: 8.5, bwMpMs: 4.8, source: 'probe' },
        initialDisplay: { cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 },
        storage: memStorage(), probe: async () => null,
        getDisplay: () => ({ cssWidth: 3384, cssHeight: 1289, dpr: 1, refreshHz: 60 }),
        isAutoDetected: () => false, isHidden: () => false, isLost: () => false, setPaused: () => {},
        applyAutoTier: () => {
          if (kind === 'throw') throw new Error('boom')
          if (kind === 'reject') return Promise.reject(new Error('async boom'))
          return Promise.resolve('superseded')
        },
        notify: (msg) => n2.push(msg), telemetry: (event, data) => t2.push({ event, data }),
        settlerConfig: { warmupMs: 100, floorDwellMs: 200, cooldownMs: 100 },
      })
      let r = null
      for (let i = 0; i < 10 && !r; i++) r = c2.tickSettler(sample)
      await new Promise((r0) => setTimeout(r0, 0))
      assert.equal(r, 'med')
      assert.equal(t2.filter((e) => e.event === 'auto_tier_settled').length, 0, `${kind} must not emit auto_tier_settled`)
      if (kind === 'superseded') {
        assert.equal(n2.length, 0, 'superseded apply shows no notice')
      } else {
        assert.equal(n2.at(-1), 'Could not finish adjusting graphics to Med')
        assert.ok(t2.some((e) => e.event === 'auto_tier_settle_failed'))
      }
    }
    console.log('  ok  settler waits for async GPU apply before notifying, reports apply failure, and triggers locked-30 fallback at min')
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
    assert.equal(ctrl.onRefreshKnown(60), boot, 'the refresh look kept the boot tier')
    assert.equal(ctrl.onViewportChanged({ ...capped, cssWidth: 3440, cssHeight: 1440 }), 'min')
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
})()

console.log('auto-detect: all checks passed')
