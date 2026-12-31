// The Graphics presets (#704, #811 follow-up, page/graphics-setup.ts): Min, Med, High, Ultra, Custom and Auto-detect
// over the real pacing feature, with no GPU and no page.
//   - autoDetect runs before boot (`load(null)`) and can be triggered again (`autoDetect()`);
//   - choosing a preset applies its `QualityFeatures` without overwriting Screen settings (limit, blur, dynamic resolution, upscaler);
//   - choosing `custom` (or editing any Custom feature) starts from the active tier (`base`, `features`) so nothing jumps;
//   - Screen's frame-rate limit (`setLimit`), Match display (`{ fps: 0 }`), and persistence alongside any Graphics preset;
//   - v4 persistence (`setup`, `autoDetect`, `base`, `features`, `limit`), v1-v3 migration, `?quality=`, `?mode=`, `?fps=max`.
//
//   node test/graphics-setup.mjs
import assert from 'node:assert/strict'

const { pacingFeature: pacing } = await import('../../../engine/page/features/pacing.ts')
const { activeStepMask, createGraphicsSetup, profileStepMask } = await import('../../../engine/page/graphics-setup.ts')
const { PHONE_MED_MAX_CANVAS_PIXELS, EMERGENCY_PHONE_MIN_SCALE, QUALITY_SPECS, detectQualityTier, qualityFeaturesOf, qualitySpecFor, qualityProfileFor, readResolutionPrefs } = await import('../../../engine/page/perf-mode.ts')
const { QUALITY_STEPS } = await import('../../../engine/page/res-governor.ts')
const { BUDGETS, setBudgetTier } = await import('../../../engine/page/bay.ts')
const { CRISP_DESKTOP_MIN_SCALE, CRISP_PHONE_MED_MIN_SCALE, CRISP_PHONE_MIN_SCALE, createCoreHandle, scaleRangeFor } = await import('../places/sf/main/boot.ts')
const { worldTakeBudgetMs } = await import('../places/sf/main/frame-budget.ts')
const { createGpuTimes } = await import('../places/sf/main/frame-gpu-times.ts')
const { createLocalLights } = await import('../places/sf/main/local-lights.ts')
const { World } = await import('../../../engine/page/world.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log(`ok ${n} ${name}`) }
const frames = (hz, seconds, t = 0) => { for (let i = 0; i < hz * seconds; i++) pacing.due((t += 1000 / hz)); return t }

ok('street queries and walk-in edits follow live upgrades and rollbacks', () => {
  const old = { memory: {} }
  const current = { memory: {}, bay_street_faces_local: (x,z) => x+z, bay_street_revision: () => 3n,
    world_stops: (x, y, z) => x + 10 * y + 100 * z,
    bay_street_face_count: () => 5, world_display_cut_tag: () => 17, surface4_at: (x, z) => 4 * x + z, world_edit_walk_in: after => after, world_trim_edited: (...box) => box[5] }
  for (const first of [old, current]) {
    const { core, swapInner } = createCoreHandle(first)
    swapInner(old)
    for (const key of Object.keys(current).filter(k => k !== 'memory')) assert.equal(core[key], undefined)
    swapInner(current)
    assert.equal(core.bay_street_revision(), 3n)
    assert.equal(core.bay_street_faces_local(4,6), 10)
    assert.equal(core.bay_street_face_count(), 5)
    assert.equal(core.world_stops(1, 2, 3), 321)
    assert.equal(core.world_display_cut_tag(), 17)
    assert.equal(core.surface4_at(5, 3), 23)
    assert.equal(core.world_edit_walk_in(17), 17)
    swapInner({ ...current, world_edit_walk_in: () => -1 })
    assert.equal(core.world_edit_walk_in.length, 0, 'do not disguise an unordered shell writer')
    swapInner(current)
    assert.equal(core.world_edit_walk_in.length, 1)
    assert.equal(core.world_trim_edited(1, 2, 3, 4, 5, 6), 6)
    const mem = core.memory
    swapInner({ ...current, memory: {}, bay_street_face_count: () => 7 })
    assert.notEqual(core.memory, mem)
    assert.equal(core.bay_street_revision(), 3n)
    assert.equal(core.bay_street_face_count(), 7)
  }
})

ok('live core rollback disables road queries and the next upgrade restores them', () => {
  const old = { ground_at: () => 10 }
  const current = { ...old, bay_road_epoch: () => 7, bay_road_field: () => 32, world_road_top: () => 9.8,
    bay_road_field_words: () => 12, bay_sidewalks: () => 64, bay_sidewalk_words: () => 80, bay_road_finish: () => 3, bay_marks_room: bytes => bytes + 8,
    world_road_step: (x, z, y, rain) => [x, z, y, rain] }
  for (const first of [current, old]) {
    const { core, swapInner } = createCoreHandle(first)
    swapInner(old)
    assert.equal(core.bay_road_epoch?.(), undefined)
    assert.equal(core.bay_road_field?.(1, 2), undefined)
    for (const key of ['bay_road_field_words', 'bay_sidewalks', 'bay_sidewalk_words', 'bay_road_finish', 'bay_marks_room', 'world_road_step']) {
      assert.equal(core[key], undefined, key)
    }
    assert.equal(core.world_road_top?.(1, 2, 10) ?? 10, 10)
    swapInner(current)
    assert.equal(core.bay_road_epoch(), 7)
    assert.equal(core.bay_road_field(1, 2), 32)
    assert.equal(core.bay_road_field_words(), 12)
    assert.equal(core.bay_sidewalks(1, 2), 64)
    assert.equal(core.bay_sidewalk_words(), 80)
    assert.equal(core.bay_road_finish(), 3)
    assert.equal(core.bay_marks_room(40), 48)
    assert.deepEqual(core.world_road_step(2, 4, 6, 8), [2, 4, 6, 8])
    assert.equal(core.world_road_top(1, 2, 10), 9.8)
  }
})

ok('a rollback to a core that knows no roofs stands things on the ground of its own city', () => {
  const old = { feet_at: (x, z) => x + z }, current = { feet_at: (x, z) => x + z, roof_at: (x, z) => x * z }
  for (const first of [current, old]) {
    const { core, swapInner } = createCoreHandle(first), { roof_at } = core
    swapInner(old)
    assert.deepEqual([core.roof_at(3, 5), roof_at(3, 5)], [8, 8])
    swapInner(current)
    assert.deepEqual([core.roof_at(3, 5), roof_at(3, 5)], [15, 15])
  }
})

/** A simulated page at 165 Hz with configurable hardware auto-detect tier. */
const page = (first = 'high', hwTier = 'high', defaultRate) => {
  const blur = []
  pacing.destroy()
  pacing.init({ tier: 'desktop', blur: (s) => blur.push(s), storage: null, display: {} })
  frames(165, 3)
  const picture = {
    tier: hwTier,
    features: qualityFeaturesOf(hwTier),
    dynamic: true,
    upscaler: QUALITY_SPECS[hwTier].upscale,
    kept: 0,
    saved: [],
    told: [],
  }
  const choice = createGraphicsSetup({
    pacing,
    detect: () => hwTier,
    ...(defaultRate ? { defaultRate } : {}),
    applyTier: (tier, features) => { picture.tier = tier; picture.features = { ...features } },
    dynamicResolution: () => { picture.dynamic = true },
    upscaler: (mode) => { picture.upscaler = mode },
    changed: (setup, meta) => picture.told.push({ setup, ...meta }),
  }, () => { picture.kept++; picture.saved.push(choice.kept()) }, first)
  return { choice, picture, blur }
}

ok('detectQualityTier maps hardware classes: igpu -> min, phone -> med, tablet/desktop/xr -> high, ultra -> ultra', () => {
  assert.equal(detectQualityTier('igpu'), 'min')
  assert.equal(detectQualityTier('phone'), 'med')
  assert.equal(detectQualityTier('tablet'), 'high')
  assert.equal(detectQualityTier('desktop'), 'high')
  assert.equal(detectQualityTier('xr'), 'high')
  assert.equal(detectQualityTier('ultra'), 'ultra')
})

ok('auto-detect runs before boot (`load(null)`) and can be re-triggered at any time (`autoDetect()`)', () => {
  const { choice, picture } = page('high', 'min')
  choice.load(null)
  assert.equal(choice.setup, 'min')
  assert.equal(choice.autoDetected, true)
  assert.equal(picture.tier, 'min')
  assert.equal(picture.features.fastShade, true)

  // Manual override clears autoDetected.
  choice.choose('high')
  assert.equal(choice.setup, 'high')
  assert.equal(choice.autoDetected, false)
  assert.equal(picture.tier, 'high')
  assert.equal(picture.features.gi, true)

  // Re-triggering auto-detect restores the detected tier and sets autoDetected back to true.
  const detected = choice.autoDetect()
  assert.equal(detected, 'min')
  assert.equal(choice.setup, 'min')
  assert.equal(choice.autoDetected, true)
  assert.equal(picture.tier, 'min')
  assert.equal(picture.features.fastShade, true)
})

ok('each preset (min, med, high, ultra) applies its feature profile without overwriting Screen settings', () => {
  const { choice, picture } = page('high', 'high')
  choice.choose('custom')
  choice.setLimit({ fps: 120 })
  picture.dynamic = false
  picture.upscaler = 'off'
  pacing.setMotionBlur(0.2, false)

  choice.choose('med')
  assert.equal(choice.setup, 'med')
  assert.equal(choice.autoDetected, false)
  assert.equal(picture.tier, 'med')
  assert.equal(picture.features.fastShade, false)
  assert.equal(picture.features.volumetrics, false)
  assert.equal(picture.features.gi, false)
  assert.equal(picture.dynamic, false, 'Screen dynamic resolution untouched')
  assert.equal(picture.upscaler, 'off', 'Screen upscaler untouched')
  assert.equal(pacing.motionBlur, 0.2, 'Screen motion blur untouched')
  assert.deepEqual(choice.limit, { fps: 120 }, 'Screen FPS limit untouched')

  choice.choose('min')
  assert.equal(picture.features.fastShade, true)

  choice.choose('ultra')
  assert.equal(picture.tier, 'ultra')
  assert.equal(picture.features.gi, true)
  assert.equal(picture.features.fastShade, false)
  assert.equal(choice.choose('nope'), undefined)
  assert.equal(choice.setup, 'ultra')
})

ok('Custom starts from the active tier as it is: its base tier, features, lock and blur; nothing jumps', () => {
  for (const tier of ['min', 'med', 'high', 'ultra']) {
    const { choice, picture } = page('high', tier)
    choice.choose(tier)
    const lock = pacing.lockedFps, blur = pacing.motionBlur
    choice.choose('custom')
    assert.equal(choice.setup, 'custom')
    assert.equal(choice.base, tier)
    assert.equal(choice.autoDetected, false)
    assert.equal(pacing.lockedFps, lock)
    assert.equal(pacing.motionBlur, blur)
    assert.deepEqual(picture.features, qualityFeaturesOf(tier))
    assert.deepEqual(choice.limit, { fps: 60, from: 'performance' })
  }
})

ok('toggling Custom features (`setFeatures`) switches to Custom and preserves the other settings', () => {
  const { choice, picture } = page('high', 'high')
  choice.choose('high')
  choice.setFeatures({ gi: false, volumetrics: false })
  assert.equal(choice.setup, 'custom')
  assert.equal(choice.base, 'high')
  assert.equal(choice.features.gi, false)
  assert.equal(choice.features.volumetrics, false)
  assert.equal(choice.features.shadows, true)
  assert.equal(picture.features.gi, false)
  assert.equal(picture.features.shadows, true)

  // Returning to Ultra puts all Ultra features back.
  choice.choose('ultra')
  assert.equal(choice.setup, 'ultra')
  assert.equal(picture.features.gi, true)
  assert.equal(picture.features.volumetrics, true)
})

ok('Custom FPS limit: Match display draws every refresh; a rate holds at or under it', () => {
  const { choice } = page()
  choice.choose('custom')
  assert.equal(pacing.lockedFps, 55)
  choice.setLimit({ fps: 0 }); assert.equal(pacing.interval, 0); assert.equal(pacing.lockedFps, 165)
  choice.setLimit({ fps: 45 }); assert.ok(Math.abs(pacing.lockedFps - 41.3) < 0.2, `${pacing.lockedFps}`)
  choice.setLimit({ fps: 30 }); assert.ok(Math.abs(pacing.lockedFps - 27.5) < 0.2); assert.equal(pacing.mode, 'quality')
  choice.setLimit({ fps: 60 }); assert.equal(pacing.lockedFps, 55); assert.equal(pacing.mode, 'performance')
  choice.setLimit({ fps: 360 }); assert.ok(Math.abs(pacing.lockedFps - 165) < 0.5)
})

ok('persistence (v4): keeps setup, autoDetect, Custom base/features, and Screen limit independently', () => {
  const { choice, picture } = page('high', 'min')
  choice.autoDetect()
  assert.deepEqual(picture.saved.at(-1), { v: 4, setup: 'min', autoDetect: true })

  choice.choose('med')
  assert.deepEqual(picture.saved.at(-1), { v: 4, setup: 'med', autoDetect: false })

  choice.setLimit({ fps: 120 })
  assert.deepEqual(picture.saved.at(-1), { v: 4, setup: 'med', autoDetect: false, limit: { fps: 120 } }, 'FPS limit stays saved under preset med without switching to Custom')

  choice.setFeatures({ gi: true })
  choice.setLimit({ fps: 100 })
  assert.deepEqual(picture.saved.at(-1), {
    v: 4,
    setup: 'custom',
    autoDetect: false,
    base: 'med',
    features: { shadows: true, mirrors: true, volumetrics: false, gi: true, fastShade: false },
    limit: { fps: 100 },
  })

  // Reloading restores custom and limit.
  const kept = JSON.parse(JSON.stringify(picture.saved.at(-1)))
  const b = page('high', 'min')
  b.choice.load(readResolutionPrefs(kept))
  assert.equal(b.choice.setup, 'custom')
  assert.equal(b.choice.base, 'med')
  assert.equal(b.choice.autoDetected, false)
  assert.equal(b.choice.features.gi, true)
  assert.deepEqual(b.choice.limit, { fps: 100 })
  assert.ok(Math.abs(pacing.lockedFps - 82.5) < 0.2)

  // Reloading an auto-detect save re-runs detect() for the current hardware while preserving Screen limit.
  const c = page('high', 'ultra')
  c.choice.load(readResolutionPrefs({ v: 4, setup: 'min', autoDetect: true, limit: { fps: 120 } }))
  assert.equal(c.choice.setup, 'ultra')
  assert.equal(c.choice.autoDetected, true)
  assert.deepEqual(c.choice.limit, { fps: 120 })
})

ok('v1-v3 migration: old quality/performance migrate to auto-detect, while custom & target=0 preserve custom', () => {
  const a = page('high', 'min')
  a.choice.load(readResolutionPrefs({ v: 3, setup: 'quality', auto: true }))
  assert.equal(a.choice.setup, 'min')
  assert.equal(a.choice.autoDetected, true)

  const b = page('high', 'min')
  b.choice.load(readResolutionPrefs({ v: 2, target: 60, auto: true }))
  assert.equal(b.choice.setup, 'min')
  assert.equal(b.choice.autoDetected, true)

  const c = page('high', 'high')
  c.choice.load(readResolutionPrefs({ v: 3, setup: 'custom', limit: { fps: 100 } }))
  assert.equal(c.choice.setup, 'custom')
  assert.equal(c.choice.autoDetected, false)
  assert.deepEqual(c.choice.limit, { fps: 100 })

  const d = page('high', 'high')
  d.choice.load(readResolutionPrefs({ v: 2, target: 0 }))
  assert.equal(d.choice.setup, 'custom')
  assert.deepEqual(d.choice.limit, { fps: 0 })
})

ok('address overrides (?quality=, ?mode=, ?fps=max) and engineer rate (--bench) are for the visit only', () => {
  const { choice, picture } = page('high', 'high')
  const q = (o) => ({ get: (k) => o[k] ?? null })
  choice.address(q({ quality: 'min' }))
  assert.equal(choice.setup, 'min'); assert.equal(picture.tier, 'min')
  choice.address(q({ mode: 'quality' }))
  assert.equal(pacing.mode, 'quality'); assert.equal(pacing.lockedFps, 33); assert.equal(choice.setup, 'min', 'visual tier stays min')
  choice.address(q({ fps: 'max' }))
  assert.equal(choice.setup, 'min', 'visual tier stays min'); assert.equal(pacing.lockedFps, 165); assert.deepEqual(choice.limit, { fps: 0 })
  assert.equal(picture.kept, 0, 'none of it is kept')

  choice.setEngineerRate(0)
  assert.equal(pacing.interval, 0); assert.equal(pacing.rate, 0)
  choice.setEngineerRate(30); assert.equal(pacing.lockedFps, 33)
  choice.setEngineerRate(60); assert.equal(pacing.lockedFps, 55)
})

const stepsOf = (mask) => QUALITY_STEPS.filter((_, i) => mask & (1 << i))
const leanSteps = ['sunTilesHalfShare', 'lightsBudget', 'gtaoOff', 'rcasOff', 'coarseDetail']
ok('one profile drives pass settings and the exact shed mask for all tiers and custom overrides', () => {
  for (const tier of ['min', 'med', 'high', 'ultra']) for (const phone of [false, true]) {
    const p = qualityProfileFor(tier, undefined, { phone })
    const spec = qualitySpecFor(tier, phone)
    assert.equal(p.tier, tier)
    assert.ok(p.coarseDetail.farDetail >= p.farDetail, 'shedding must not add distant geometry')
    for (const key of ['gi', 'restir', 'sparseVis', 'gtao', 'taaSharp', 'marchDetail', 'maxCanvasPixels', 'dynShadows', 'froxelFog']) {
      assert.equal(p[key], spec[key], tier + ' ' + key)
    }
    assert.equal(activeStepMask(qualityFeaturesOf(tier), tier, phone), profileStepMask(p))
    assert.deepEqual(stepsOf(profileStepMask(p)), tier === 'min' ? ['coarseDetail'] : phone || tier === 'med' ? leanSteps : QUALITY_STEPS)
  }
  const custom = qualityProfileFor('med', { ...qualityFeaturesOf('med'), gi: true, volumetrics: true })
  assert.equal(custom.restir, true)
  assert.equal(custom.froxelFog, true)
  assert.deepEqual(stepsOf(profileStepMask(custom)), QUALITY_STEPS)
  const optIn = qualityProfileFor('high', undefined, { phone: true, restirOverride: true })
  assert.equal(optIn.gi, false)
  assert.ok(stepsOf(profileStepMask(optIn)).includes('restirOff'))
  for (const context of [{ xr: true }, { hasCompute: false }, { restirOverride: false }, { query: new URLSearchParams('restir=0') }]) {
    assert.equal(stepsOf(profileStepMask(qualityProfileFor('high', undefined, context))).includes('restirOff'), false)
  }
})

ok('lower (#941): a chosen tier that does not hold the rate runs lower this session, and the choice is still what is kept', () => {
  const { choice, picture } = page('high', 'min')
  choice.load({ v: 4, setup: 'ultra', autoDetect: false })
  assert.equal(choice.setup, 'ultra')
  choice.lower('high')
  choice.lower('med')
  assert.equal(picture.tier, 'med')
  assert.equal(choice.setup, 'med', 'Settings shows what runs')
  assert.equal(choice.autoDetected, false)
  assert.equal(choice.chosen, 'ultra', 'from before the first lowering')
  assert.equal(picture.kept, 0, 'lowering saves nothing')
  choice.setLimit({ fps: 30 })
  assert.equal(picture.saved.at(-1).setup, 'ultra', 'saving another setting keeps the chosen tier, not the lowered one')
  // Choosing a tier ends it; Custom from a lowered tier starts from what runs and keeps that.
  choice.choose('high')
  assert.equal(choice.chosen, null)
  assert.equal(picture.saved.at(-1).setup, 'high')
  choice.lower('med')
  choice.setFeatures({ mirrors: false })
  assert.equal(choice.chosen, null)
  assert.equal(picture.saved.at(-1).setup, 'custom')
  assert.equal(picture.saved.at(-1).base, 'med')
  // A detected tier stays detected (nothing chosen to keep), and Custom is never lowered.
  const auto = page('high', 'high')
  auto.choice.load(null)
  auto.choice.lower('med')
  assert.equal(auto.choice.autoDetected, true)
  assert.equal(auto.choice.chosen, null)
  auto.choice.choose('custom')
  auto.choice.lower('min')
  assert.equal(auto.choice.setup, 'custom')
  assert.equal(auto.picture.tier, 'med')
})

ok('locked-30 boot default, session-only lowerRate, and min emergency floor (#941)', () => {
  // Auto-detected min on a slow GPU defaults to 30 fps, and leaving min restores 60 fps on every path.
  const slowBoot = page('high', 'min', () => 30)
  slowBoot.choice.load(null)
  assert.equal(slowBoot.choice.setup, 'min')
  assert.equal(slowBoot.choice.loweredRate, 30)
  assert.equal(pacing.rate, 30)
  assert.equal(pacing.mode, 'quality')
  // Choosing a higher preset or URL override restores pacing to 60.
  slowBoot.choice.choose('ultra')
  assert.equal(slowBoot.choice.loweredRate, null)
  assert.equal(pacing.rate, 60)
  assert.equal(pacing.mode, 'performance')
  // Re-running autoDetect re-applies the 30 default when still on slow min.
  slowBoot.choice.autoDetect(false)
  assert.equal(slowBoot.choice.loweredRate, 30)
  assert.equal(pacing.rate, 30)
  // URL `?quality=ultra` clears the 30 lock and restores 60.
  slowBoot.choice.address({ get: (k) => (k === 'quality' ? 'ultra' : null) })
  assert.equal(slowBoot.choice.loweredRate, null)
  assert.equal(pacing.rate, 60)

  // Min picked by hand on the same machine aims at the same 30, kept or chosen in play; a limit the player set is theirs (#1880).
  const picked = page('high', 'min', () => 30)
  picked.choice.load({ v: 4, setup: 'min', autoDetect: false })
  assert.equal(pacing.rate, 30, 'a kept min')
  picked.choice.choose('high')
  assert.equal(pacing.rate, 60)
  picked.choice.choose('min')
  assert.equal(pacing.rate, 30, 'min chosen in play')
  picked.choice.load({ v: 4, setup: 'min', autoDetect: false, limit: { fps: 60 } })
  assert.equal(pacing.rate, 60, 'the player asked for 60')
  const able = page('high', 'med', () => 60)
  able.choice.load({ v: 4, setup: 'min', autoDetect: false })
  assert.equal(pacing.rate, 60, 'a machine that makes 60 at min')

  const savedUltra = page('high', 'min', () => 30)
  savedUltra.choice.load({ v: 4, setup: 'ultra', autoDetect: false })
  assert.equal(savedUltra.choice.setup, 'ultra')
  assert.equal(pacing.rate, 60)
  assert.equal(savedUltra.choice.loweredRate, null)

  // Session-only lowerRate(30) locks pacing to 30 while keeping governor in `drive` role at its floor (never jumping scale up to Quality guard ceiling, #941).
  savedUltra.choice.lower('min')
  savedUltra.choice.lowerRate(30)
  assert.equal(pacing.rate, 30)
  assert.equal(pacing.governor.role, 'drive', 'fallback locked 30 keeps governor in drive role')
  assert.equal(pacing.governor.scale, pacing.governor.floor, 'fallback locked 30 starts cleanly at the floor')
  assert.equal(savedUltra.choice.loweredRate, 30)
  assert.equal(savedUltra.picture.kept, 0)
  assert.deepEqual(savedUltra.choice.kept(), { v: 4, setup: 'ultra', autoDetect: false })

  // Leaving fallback 30 via setLimit(30) or pacing.setMode('quality') restores normal Quality guard mode.
  savedUltra.choice.setLimit({ fps: 30 }, false)
  assert.equal(savedUltra.choice.loweredRate, null)
  assert.equal(pacing.rate, 30)
  assert.equal(pacing.governor.role, 'guard', 'explicit 30 fps limit returns governor to Quality guard role')
  savedUltra.choice.choose('med')
  assert.equal(pacing.governor.role, 'guard')
  savedUltra.choice.setLimit({ fps: 60, from: 'performance' }, false)
  assert.equal(pacing.rate, 60)
  assert.equal(pacing.governor.role, 'drive')
  savedUltra.choice.lowerRate(30)
  assert.equal(pacing.governor.role, 'drive')
  pacing.setMode('quality')
  assert.equal(pacing.governor.role, 'guard', 'setMode(quality) clears keepDrivingRole and restores guard')
  savedUltra.choice.choose('med')
  assert.equal(savedUltra.choice.loweredRate, null)
  assert.equal(pacing.rate, 60)
  savedUltra.choice.lowerRate(30)
  assert.equal(pacing.rate, 30)
  savedUltra.choice.choose('custom')
  assert.equal(savedUltra.choice.loweredRate, null)
  assert.equal(pacing.rate, 60)
  // Custom ignores lowerRate.
  savedUltra.choice.lowerRate(30)
  assert.equal(savedUltra.choice.loweredRate, null)
  assert.equal(pacing.rate, 60)

  // Crisp Resolution First floors (#1598): desktop/igpu/tablet/xr clamp >= 0.80x (never 0.35-0.50x mush),
  // phone med clamps >= 0.95x (~1.30-1.44M px), and phone high/ultra/min clamps >= 0.90x (~1.36-1.68M px).
  assert.equal(QUALITY_SPECS.min.farDetail, 12)
  assert.equal(QUALITY_SPECS.min.marchDetail, 4.5)
  assert.equal(QUALITY_SPECS.min.maxCanvasPixels, 480_000)
  assert.equal(QUALITY_SPECS.med.farDetail, 1.5)
  assert.equal(BUDGETS.igpu.driveMinRenderScale, CRISP_DESKTOP_MIN_SCALE)
  setBudgetTier('igpu')
  assert.equal(scaleRangeFor('off', 'min', true, false).min, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('off', 'min', true, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('off', 'med', false, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  setBudgetTier('phone')
  assert.equal(scaleRangeFor('off', 'min', true, true).min, CRISP_PHONE_MIN_SCALE)
  assert.equal(scaleRangeFor('off', 'min', true, true).driveMin, CRISP_PHONE_MIN_SCALE)
  assert.equal(scaleRangeFor('tsr', 'med', false, true).min, CRISP_PHONE_MED_MIN_SCALE)
  assert.equal(scaleRangeFor('tsr', 'med', false, true).driveMin, CRISP_PHONE_MED_MIN_SCALE)
  assert.equal(scaleRangeFor('tsr', 'ultra', false, true).driveMin, CRISP_PHONE_MIN_SCALE)
  setBudgetTier('tablet')
  assert.equal(scaleRangeFor('off', 'min', true, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('off', 'med', false, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  setBudgetTier('xr')
  assert.equal(scaleRangeFor('off', 'min', true, false).min, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('off', 'min', true, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  setBudgetTier('desktop')
  assert.equal(scaleRangeFor('tsr', 'high', false, false).driveMin, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('tsr', 'high', false, false, 1.0).driveMin, CRISP_DESKTOP_MIN_SCALE)
  assert.equal(scaleRangeFor('tsr', 'high', false, false, 0.67).max, 0.67)
  assert.equal(scaleRangeFor('tsr', 'high', false, false, 0.67).driveMin, 0.67)

})

const { createGraphicsSettings } = await import('../places/sf/main/graphics-settings.ts')

const okAsync = async (name, fn) => { await fn(); n++; console.log(`ok ${n} ${name}`) }

await okAsync('createGraphicsSettings (#1272, #1273): switching med -> min clears gtao before fastShade, skips abandoned heavy passes, and forbids live auto-tier rebuilds', async () => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevInnerW = globalThis.innerWidth
  const prevInnerH = globalThis.innerHeight
  const prevDpr = globalThis.devicePixelRatio
  globalThis.document = { hidden: false }
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0)
  globalThis.innerWidth = 440
  globalThis.innerHeight = 956
  globalThis.devicePixelRatio = 2
  try {
    setBudgetTier('phone')
    pacing.destroy()
    pacing.init({ tier: 'phone', blur: () => {}, storage: null, display: {} })
    frames(120, 2)

    const ops = []
    const notices = []
    const tele = []
    let fastShade = false
    let autotile = true
    let gtao = true
    let sparseVis = false
    let splitRefl = false
    let warmReject = false
    let hungMedPass = true
    const march = {
      detail: 1,
      taaMeta: true,
      envProbeStats: { size: 128 },
      get fastShade() { return fastShade },
      set fastShade(v) { ops.push(`fastShade=${v}(gtao=${gtao})`); fastShade = v },
      get autotile() { return autotile },
      set autotile(v) { ops.push(`autotile=${v}`); autotile = v },
      get gtao() { return gtao },
      set gtao(v) { ops.push(`gtao=${v}`); gtao = v },
      get sparseVis() { return sparseVis },
      set sparseVis(v) { sparseVis = v },
      get splitRefl() { return splitRefl },
      set splitRefl(v) { splitRefl = v },
      whenWarm: () => (warmReject ? Promise.reject(new Error('compile failed')) : Promise.resolve()),
      setEnvProbeSize: () => Promise.resolve(),
    }
    const storeMap = new Map()
    const storage = {
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => { storeMap.set(k, String(v)) },
      removeItem: (k) => { storeMap.delete(k) },
    }
    const device = {
      lost: new Promise(() => {}),
      queue: { onSubmittedWorkDone: async () => {} },
    }
    let flags = 0
    let dynShadowsOn = false, volCloudsOn = false, froxelFogOn = false
    const ctrl = createGraphicsSettings({
      query: new URLSearchParams(''),
      canvas: { width: 880, height: 1912 },
      laid: { w: 440, h: 956 },
      gpu: { device, canTime: false },
      device,
      march,
      over: { notice: (msg) => { notices.push(msg); return () => {} } },
      pacing,
      off: new Set(),
      phone: true,
      budgetTier: 'phone',
      hasCompute: true,
      stageWorkbench: false,
      podiumHost: false,
      eagerAll: false,
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: true },
      bootAuto: { memoryTier: 'constrained', fingerprint: 'iphone-test', rates: { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, probed: true },
      bootDisplay: { cssWidth: 440, cssHeight: 956, dpr: 2, refreshHz: 120 },
      bootTier: 'med',
      bootFeatures: qualityFeaturesOf('med'),
      initialAutoTier: 'min',
      hasExplicitTier: false,
      hasSavedTier: true,
      savedResPrefs: { v: 4, setup: 'med', autoDetect: false },
      savedLegacyGfx: null,
      savedUpPrefs: null,
      initialActiveMaxCanvasPixels: BUDGETS.phone.maxCanvasPixels,
      initialUpscaleMode: 'tsr',
      initialTaaEnabled: false,
      initialTaaSharpness: 0,
      initialUserSetUpscale: false,
      initialUserSetSharpness: false,
      initialUserSetMotionBlur: false,
      storage,
      getTelemetry: () => ({ event: (e, d) => tele.push({ e, d }) }),
      getSettingsOpen: () => false,
      getNearPainted: () => true,
      getFirstDrawn: () => true,
      isLost: () => false,
      setPaused: () => {},
      getWorkCpuMs: () => 4,
      getFlags: () => flags,
      setFlags: (f) => { flags = f },
      getGiOverride: () => null,
      getRestirOverride: () => null,
      getTaaPass: () => null,
      getTaaFailed: () => false,
      ensureTaa: () => {},
      resetTaa: () => {},
      getDynShadowsEnabled: () => dynShadowsOn,
      setDynShadowsEnabled: (v) => { dynShadowsOn = v },
      getDynShadows: () => null,
      getDynShadowsSize: () => 0,
      ensureDynShadows: () => {},
      getVolCloudsEnabled: () => volCloudsOn,
      setVolCloudsEnabled: (v) => { volCloudsOn = v },
      getVolClouds: () => null,
      ensureVolClouds: () => {},
      getFroxelFogEnabled: () => froxelFogOn,
      setFroxelFogEnabled: (v) => { froxelFogOn = v },
      getFroxelFog: () => null,
      ensureFroxelFog: () => {},
      getGiPass: () => null,
      ensureGiPass: () => {},
      getRestirPass: () => null,
      ensureRestirPass: () => {},
      // Simulate abandoned heavy-tier pass compilation from `med` that never resolves.
      getOpeningPasses: () => (hungMedPass ? [new Promise(() => {})] : []),
      getTaaMs: () => 0,
      getLastFroxelFogActive: () => false,
      getFroxelFogMs: () => 0,
      getLastDynShadowActive: () => false,
      getDynShadowsMs: () => 0,
      getLastVolCloudsActive: () => false,
      getVolCloudsMs: () => 0,
    })

    // 1. Live auto triggers (resize, refresh, GPU-exhausted settler) must NEVER freeze or notify (#1273).
    ops.length = 0
    ctrl.onViewportChanged()
    ctrl.autoDetectCtrl.onRefreshKnown(120)
    for (let i = 0; i < 100; i++) {
      ctrl.autoDetectCtrl.tickSettler({
        dtMs: 100, eligible: true, tier: 'med', driving: true, scale: 0.5, floor: 0.5,
        shed: 3, clocked: false, whole: false, totalGpuMs: 0, budgetMs: 16.67, lateShare: 0.8, workCpuMs: 4, canLock30: true,
      })
    }
    assert.equal(ctrl.settingsApplying, false, 'live auto triggers must never enter settingsApplying freeze state (#1273)')
    assert.equal(ctrl.activeTier, 'med', 'live auto triggers must never switch tier mid-gameplay (#1273)')
    assert.deepEqual(ops, [], 'live auto triggers must never mutate shader/pipeline flags (#1273)')
    assert.deepEqual(notices, [], 'live auto triggers must never show toast popups (#1273)')

    // 2. Explicit user switch med -> min clears gtao BEFORE fastShade and finishes cleanly despite hung med opening pass (#1272).
    const applyingTrace = []
    const unsub = ctrl.graphics.onApplying((a) => applyingTrace.push(a))
    ctrl.graphics.set('min')
    assert.equal(ctrl.settingsApplying, true)
    // Wait for finishSettingsApply (220 ms min hold + microtasks).
    const startWait = performance.now()
    while (ctrl.settingsApplying && performance.now() - startWait < 2000) {
      await new Promise((r) => setTimeout(r, 20))
    }
    unsub()
    assert.equal(ctrl.settingsApplying, false, 'switching med -> min must complete cleanly without hanging on abandoned med opening passes (#1272)')
    assert.deepEqual(applyingTrace, [true, false])
    const gtaoIdx = ops.indexOf('gtao=false')
    const fastIdx = ops.findIndex((o) => o.startsWith('fastShade=true'))
    assert.ok(gtaoIdx >= 0 && fastIdx > gtaoIdx, `gtao=false must run before fastShade=true (ops=${ops.join(', ')})`)
    assert.equal(ops[fastIdx], 'fastShade=true(gtao=false)', 'fastShade warms with gtao already disabled (#1272)')
    assert.equal(tele.some((t) => t.e === 'graphics_apply_failed'), false)

    // 3. When march.whenWarm() rejects, applying still settles and clears settingsApplying cleanly without hanging.
    hungMedPass = false
    warmReject = true
    ctrl.graphics.set('med')
    const startReject = performance.now()
    while (ctrl.settingsApplying && performance.now() - startReject < 2000) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(ctrl.settingsApplying, false, 'rejected whenWarm() still exits applying state cleanly')
  } finally {
    setBudgetTier('desktop')
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf
    if (prevInnerW === undefined) delete globalThis.innerWidth; else globalThis.innerWidth = prevInnerW
    if (prevInnerH === undefined) delete globalThis.innerHeight; else globalThis.innerHeight = prevInnerH
    if (prevDpr === undefined) delete globalThis.devicePixelRatio; else globalThis.devicePixelRatio = prevDpr
  }
})

await okAsync('createGraphicsSettings (#1598): upscaler presets keep governor active when Dynamic Resolution ON, strictly honor Dynamic Resolution OFF, and enforce crisp floors', async () => {
  const prevUsage = globalThis.GPUTextureUsage
  globalThis.GPUTextureUsage ??= { RENDER_ATTACHMENT: 16, COPY_SRC: 1, TEXTURE_BINDING: 4 }
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevInnerW = globalThis.innerWidth
  const prevInnerH = globalThis.innerHeight
  const prevDpr = globalThis.devicePixelRatio
  globalThis.document = { hidden: false }
  globalThis.window = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0)
  try {
    const makeCtrl = ({ phone, budgetTier, tier, dpr, cssW, cssH, savedRes = null, savedUp = null, canTime = !phone, podiumHost = false, search = '', rates = { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' } }) => {
      globalThis.innerWidth = cssW
      globalThis.innerHeight = cssH
      globalThis.devicePixelRatio = dpr
      setBudgetTier(budgetTier)
      pacing.destroy()
      const features = qualityFeaturesOf(tier)
      const initRange = scaleRangeFor('tsr', tier, features.fastShade, phone, null, activeStepMask(features, tier, phone))
      pacing.init({ tier: budgetTier, blur: () => {}, storage: null, display: {}, scaleRange: initRange })
      frames(60, 2)
      const storeMap = new Map()
      const storage = {
        getItem: (k) => storeMap.get(k) ?? null,
        setItem: (k, v) => { storeMap.set(k, String(v)) },
        removeItem: (k) => { storeMap.delete(k) },
      }
      const device = { createTexture: () => ({ createView: () => ({}), destroy() {} }), lost: new Promise(() => {}), queue: { onSubmittedWorkDone: async () => {} } }
      let flags = 0, dynShadowsOn = false, volCloudsOn = false, froxelFogOn = false
      const spec = qualitySpecFor(tier, phone)
      const march = {
        detail: spec.marchDetail, taaMeta: spec.taaMeta, fastShade: features.fastShade, autotile: !features.fastShade, gtao: spec.gtao,
        sparseVis: spec.sparseVis, splitRefl: spec.splitRefl,
        envProbeStats: { size: spec.envProbeSize },
        whenWarm: () => Promise.resolve(),
        setEnvProbeSize: () => Promise.resolve(),
      }
      const events = []
      const ctrl = createGraphicsSettings({
        query: new URLSearchParams(search),
        canvas: { width: cssW * Math.min(dpr, 2), height: cssH * Math.min(dpr, 2) },
        laid: { w: cssW, h: cssH },
        gpu: { device, canTime },
        device,
        march,
        over: { notice: () => () => {} },
        pacing,
        off: new Set(),
        phone,
        budgetTier,
        hasCompute: true,
        stageWorkbench: false,
        podiumHost,
        eagerAll: false,
        adapterHints: { vendor: phone ? 'apple' : 'amd', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: phone },
        bootAuto: { memoryTier: phone ? 'constrained' : 'standard', fingerprint: 'test-1598', rates, probed: true },
        bootDisplay: { cssWidth: cssW, cssHeight: cssH, dpr: Math.min(dpr, 2), refreshHz: 60 },
        bootTier: tier,
        bootFeatures: features,
        initialAutoTier: tier,
        hasExplicitTier: false,
        hasSavedTier: false,
        savedResPrefs: savedRes,
        savedLegacyGfx: null,
        savedUpPrefs: savedUp,
        initialActiveMaxCanvasPixels: phone && tier === 'med' ? PHONE_MED_MAX_CANVAS_PIXELS : BUDGETS[budgetTier].maxCanvasPixels,
        initialUpscaleMode: spec.upscale,
        initialTaaEnabled: spec.upscale !== 'off',
        initialTaaSharpness: spec.taaSharp ? 0.34 : 0,
        initialUserSetUpscale: false,
        initialUserSetSharpness: false,
        initialUserSetMotionBlur: false,
        storage,
        getTelemetry: () => ({ event: (name, data) => events.push({ name, data }) }),
        getSettingsOpen: () => false,
        getNearPainted: () => true,
        getFirstDrawn: () => true,
        isLost: () => false,
        setPaused: () => {},
        getWorkCpuMs: () => 4,
        getFlags: () => flags,
        setFlags: (f) => { flags = f },
        getGiOverride: () => null,
        getRestirOverride: () => null,
        getTaaPass: () => ({}),
        getTaaFailed: () => false,
        ensureTaa: () => {},
        resetTaa: () => {},
        getDynShadowsEnabled: () => dynShadowsOn,
        setDynShadowsEnabled: (v) => { dynShadowsOn = v },
        getDynShadows: () => null,
        getDynShadowsSize: () => 0,
        ensureDynShadows: () => {},
        getVolCloudsEnabled: () => volCloudsOn,
        setVolCloudsEnabled: (v) => { volCloudsOn = v },
        getVolClouds: () => null,
        ensureVolClouds: () => {},
        getFroxelFogEnabled: () => froxelFogOn,
        setFroxelFogEnabled: (v) => { froxelFogOn = v },
        getFroxelFog: () => null,
        ensureFroxelFog: () => {},
        getGiPass: () => null,
        ensureGiPass: () => {},
        getRestirPass: () => null,
        ensureRestirPass: () => {},
        getOpeningPasses: () => [],
        getTaaMs: () => 1,
        getLastFroxelFogActive: () => false,
        getFroxelFogMs: () => 0,
        getLastDynShadowActive: () => false,
        getDynShadowsMs: () => 0,
        getLastVolCloudsActive: () => false,
        getVolCloudsMs: () => 0,
      })
      return { ctrl, storeMap, march, events }
    }

    const mobile = { phone: true, budgetTier: 'phone', tier: 'med', dpr: 3, cssW: 440, cssH: 956 }
    const landscape = { ...mobile, cssW: 826, cssH: 378 }
    const wide = { phone: false, budgetTier: 'desktop', tier: 'med', dpr: 1, cssW: 3334, cssH: 1288 }
    ok('#1880 quality saves cannot turn a temporary pin into a manual scale', () => {
      for (const podiumHost of [true, false]) {
        const { ctrl, storeMap } = makeCtrl({ ...landscape, podiumHost })
        if (!podiumHost) pacing.governor.pin(0.59)
        ctrl.graphics.set('med')
        assert.equal(pacing.governor.role, 'off', 'temporary pin still applies for this visit')
        const savedRes = readResolutionPrefs(JSON.parse(storeMap.get('village.resolution')))
        const next = makeCtrl({ ...landscape, savedRes })
        next.ctrl.keptGraphics()
        assert.equal(pacing.governor.role, 'drive')
        assert.equal(next.ctrl.engineGraphics.resolution.auto, true)
      }
    })

    ok('#1880 Medium draws the capped canvas and sheds on ultrawide desktop and landscape phone', () => {
      for (const config of [wide, { ...wide, dpr: 2 }, landscape]) {
        const { ctrl, storeMap } = makeCtrl(config)
        ctrl.keptGraphics()
        assert.equal(pacing.governor.role, 'drive')
        for (const setup of ['high', 'min', 'ultra', 'med']) {
          ctrl.resolve({ setup })
          assert.equal(pacing.governor.role, 'drive')
        }
        const saved = JSON.parse(storeMap.get('village.resolution'))
        assert.equal(saved.autoDetect, false)
        assert.equal(saved.auto, true)
        const [w, h] = ctrl.fit().size
        assert.ok(w * h <= (config.phone ? 1_440_000 : 2_073_600) * 1.003)
        for (let i = 0; i < 240; i++) {
          if (!config.phone) pacing.governor.sample(ctrl.scale, 42, 5, 47)
          ctrl.steer(1000 / 60, 50, false, 4, false, 4)
        }
        assert.equal(ctrl.scale, config.phone ? 0.95 : 0.8)
        assert.ok(ctrl.shedding('lightsBudget'))
        assert.equal(pacing.governor.role, 'drive')
      }
    })

    ok('#1880 saved Balanced and Quality ceilings keep driving, old manual values stay pinned', () => {
      for (const [preset, scale] of [['balanced', 0.59], ['quality', 0.67]]) {
        for (const auto of [true, false]) {
          const savedRes = readResolutionPrefs({ v: 4, setup: 'med', autoDetect: false, auto, scale })
          const { ctrl } = makeCtrl({ ...landscape, savedRes, savedUp: auto ? { preset } : null })
          ctrl.keptGraphics()
          ctrl.graphics.set('med')
          assert.equal(pacing.governor.role, auto ? 'drive' : 'off')
          assert.equal(ctrl.scale, auto ? CRISP_PHONE_MIN_SCALE : scale)
          assert.equal(ctrl.graphics.upscaler.get().preset, preset)
        }
      }
    })

    ok('#1880 Medium budgets rendered pixels on a slow integrated GPU only while driving', () => {
      for (const [marchMpMs, cap] of [[4, 750_000], [1.15, 921_600]]) {
        const { ctrl } = makeCtrl({ ...wide, budgetTier: 'igpu', rates: { marchMpMs, bwMpMs: 0.73, source: 'probe' } })
        ctrl.graphics.set('med')
        assert.equal(ctrl.activeMaxCanvasPixels, cap)
        assert.equal(ctrl.activeSpec.fastShade, false)
        assert.equal(pacing.governor.role, 'drive')
        const [w, h] = ctrl.fit().size
        assert.ok(Math.abs(w * h - cap * 0.8 ** 2) < 2500)
        ctrl.resolve({ auto: false })
        assert.equal(ctrl.activeMaxCanvasPixels, 921_600)
        ctrl.resolve({ scale: 1 })
        ctrl.graphics.set('high')
        ctrl.graphics.set('med')
        assert.equal(ctrl.activeMaxCanvasPixels, 921_600)
        assert.equal(ctrl.scale, 1)
        ctrl.resolve({ auto: true })
        assert.equal(ctrl.activeMaxCanvasPixels, cap)
      }
    })

    ok('#1880 a fixed Medium scale retains the integrated GPU canvas at boot', () => {
      for (const prefs of [{ search: 'scale=1' }, { savedRes: { auto: false, scale: 1 } }, { podiumHost: true }]) {
        const { ctrl } = makeCtrl({ ...wide, budgetTier: 'igpu', rates: { marchMpMs: 4, bwMpMs: 0.73, source: 'probe' }, ...prefs })
        ctrl.keptGraphics()
        assert.equal(ctrl.activeMaxCanvasPixels, 921_600)
        assert.equal(pacing.governor.role, 'off')
      }
    })

    ok('#1880 Dynamic off and manual scales survive quality changes, auto-detect and reload', () => {
      for (const config of [wide, landscape]) {
        for (const [input, reason] of [[{ auto: false }, 'dynamic-off'], [{ scale: 0.59 }, 'manual-scale']]) {
          const { ctrl, storeMap } = makeCtrl(config)
          ctrl.resolve(input)
          const scale = ctrl.scale
          for (const setup of ['high', 'min', 'ultra', 'med']) {
            ctrl.graphics.set(setup)
            assert.equal(pacing.governor.pinnedReason, reason)
            assert.equal(ctrl.scale, scale)
          }
          ctrl.graphics.autoDetect()
          assert.equal(pacing.governor.role, 'off')
          const savedRes = readResolutionPrefs(JSON.parse(storeMap.get('village.resolution')))
          const next = makeCtrl({ ...config, savedRes })
          next.ctrl.keptGraphics()
          assert.equal(next.ctrl.scale, scale)
          assert.equal(pacing.governor.pinnedReason, 'saved-scale')
        }
      }
    })

    ok('saved, address, manual and switch pins explain the fixed floor and survive the Auto upscaler preset', () => {
      for (const [search, reason] of [['', 'saved-scale'], ['scale=0.63', 'query-scale']]) {
        const { ctrl, events, storeMap } = makeCtrl({ ...mobile, search, savedRes: { auto: false, scale: 0.67 } })
        ctrl.keptGraphics()
        ctrl.graphics.upscaler.setPreset('auto')
        ctrl.steer(16.67, 55, false, 4, false, 4)
        const snapshot = ctrl.engineGraphics.resolution
        assert.equal(snapshot.pinned, true)
        assert.equal(snapshot.pinnedReason, reason)
        assert.equal(snapshot.scale, search ? 0.63 : 0.67)
        assert.equal(snapshot.floor, snapshot.scale)
        assert.equal(snapshot.floor, pacing.governor.floor)
        assert.equal(events.find(e => e.name === 'graphics_effective').data.pinnedReason, reason)
        ctrl.resolve({ auto: true })
        assert.equal(ctrl.engineGraphics.resolution.pinnedReason, search ? reason : null)
        if (!search) assert.ok(ctrl.scale >= 0.95)
        else assert.equal(JSON.parse(storeMap.get('village.resolution')).scale, 0.67)
      }
      const { ctrl } = makeCtrl(mobile)
      ctrl.resolve({ auto: false })
      assert.equal(ctrl.engineGraphics.resolution.pinnedReason, 'dynamic-off')
      ctrl.resolve({ scale: 0.67 })
      assert.equal(ctrl.engineGraphics.resolution.pinnedReason, 'manual-scale')
    })

    ok('phone and iGPU shed real work before pixels and restore in reverse after sustained headroom', () => {
      for (const config of [mobile, { ...mobile, phone: false, budgetTier: 'igpu', dpr: 1 }]) {
        const { ctrl, march } = makeCtrl(config)
        ctrl.keptGraphics()
        const tick = (ms) => {
          if (!config.phone) pacing.governor.sample(ctrl.scale, ms * 0.75, 0, ms)
          ctrl.steer(16.67, ms > 16.67 ? 33.33 : 16.67, false, 4, false, 4)
        }
        for (let i = 0; i < 180; i++) tick(8)
        const initial = ctrl.engineGraphics.resolution.effective
        assert.ok(initial.sharpness > 0)
        assert.equal(initial.tier, 'med')
        assert.equal(initial.restirRan, null)
        march.gtaoRan = true
        march.restirRan = false
        const seen = []
        const sample = () => {
          const e = ctrl.engineGraphics.resolution.effective
          assert.equal(e.gtaoRan, true)
          assert.equal(e.restirRan, false)
          assert.equal(e.marchDetail, march.detail)
          assert.equal(e.sharpness, ctrl.taaSharpness)
          if (e.steps.length !== seen.at(-1)) seen.push(e.steps.length)
          return e
        }
        sample()
        for (let i = 0; i < 260; i++) {
          tick(config.phone ? 30 : 18 * ctrl.scale ** 2)
          const e = sample()
          if (ctrl.scale < 1) assert.deepEqual(e.steps, leanSteps, config.budgetTier + ' shed every active step before lowering scale')
        }
        assert.deepEqual(seen, [0, 1, 2, 3, 4, 5])
        assert.equal(ctrl.taaSharpness, 0)
        assert.equal(march.detail, 2.25)
        assert.ok(ctrl.graphics.upscaler.get().sharpness > 0, 'shedding preserves the saved preference')
        for (let i = 0; i < 10; i++) tick(7)
        assert.deepEqual(sample().steps, leanSteps, 'brief headroom does not undo cuts')
        for (let i = 0; i < 1800; i++) { tick(7); sample() }
        assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0])
        assert.equal(ctrl.taaSharpness, initial.sharpness)
        assert.equal(march.detail, initial.marchDetail)
        assert.equal(ctrl.scale, 1)
        for (let i = 0; i < 300; i++) {
          tick(60)
          assert.ok(ctrl.scale >= (config.phone ? 0.95 : 0.8), 'severe pressure preserves the automatic floor')
        }
        ctrl.resolve({ auto: false })
        assert.equal(march.detail, initial.marchDetail)
        assert.equal(ctrl.taaSharpness, initial.sharpness)
        assert.deepEqual(sample().steps, [])
      }
    })

    ok('masked detail and RCAS never override address settings or count as recoverable work', () => {
      const { ctrl } = makeCtrl({ ...mobile, search: 'detail=1&taa_sharp=0.34' })
      assert.deepEqual(stepsOf(pacing.governor.range.stepMask), leanSteps.slice(0, -2))
      for (let i = 0; i < 150; i++) ctrl.steer(16.67, 50, false, 4, false, 4)
      assert.equal(ctrl.taaSharpness, 0.34)
    })

    // 1. Desktop with Dynamic Resolution OFF: strictly honored across all upscaler presets, upscaler modes, load, and reload.
    {
      const { ctrl, storeMap } = makeCtrl({ phone: false, budgetTier: 'desktop', tier: 'high', dpr: 1, cssW: 1920, cssH: 1080 })
      ctrl.graphics.resolution.set({ auto: false })
      assert.equal(ctrl.graphics.resolution.get().auto, false)
      assert.equal(pacing.governor.role, 'off')
      assert.equal(pacing.governor.pinned, true)
      for (const [preset, expectedScale] of [['native', 1.0], ['quality', 0.67], ['balanced', 0.59], ['performance', 0.5]]) {
        ctrl.graphics.upscaler.setPreset(preset)
        assert.equal(ctrl.graphics.resolution.get().auto, false, `Dynamic Resolution OFF must remain OFF after setPreset(${preset})`)
        assert.equal(pacing.governor.role, 'off', `governor.role stays off after setPreset(${preset})`)
        assert.equal(pacing.governor.pinned, true)
        assert.equal(ctrl.graphics.resolution.get().scale, expectedScale)
        assert.equal(ctrl.graphics.upscaler.get().preset, preset)
      }
      ctrl.graphics.upscaler.setMode('easu')
      assert.equal(ctrl.graphics.resolution.get().auto, false, 'Dynamic Resolution OFF survives upscaler mode change')
      assert.equal(pacing.governor.role, 'off')
      // Sustained heavy GPU load does NOT wake the governor when Dynamic Resolution is OFF.
      for (let i = 0; i < 300; i++) {
        if (i % 3 === 0) pacing.governor.sample(ctrl.scale, 30, 8, 38)
        ctrl.steer(16.67, 50, false, 4, false, 4)
      }
      assert.equal(pacing.governor.role, 'off')
      assert.equal(pacing.governor.shed, 0, 'governor sheds nothing when Dynamic Resolution is OFF')
      assert.equal(ctrl.scale, 0.5)

      // Reload with saved prefs strictly preserves Dynamic Resolution OFF.
      const savedRes = readResolutionPrefs(JSON.parse(storeMap.get('village.resolution')))
      const savedUp = JSON.parse(storeMap.get('village.upscaler') ?? 'null')
      const reloaded = makeCtrl({ phone: false, budgetTier: 'desktop', tier: 'high', dpr: 1, cssW: 1920, cssH: 1080, savedRes, savedUp })
      reloaded.ctrl.keptGraphics()
      assert.equal(reloaded.ctrl.graphics.resolution.get().auto, false, 'reload honors saved Dynamic Resolution OFF')
      assert.equal(pacing.governor.role, 'off')
      assert.equal(reloaded.ctrl.scale, 0.5)
    }

    // 2. Desktop with Dynamic Resolution ON + upscaler preset: governor stays active, sheds passes FIRST, clamps at crisp >= 0.80 floor.
    {
      const { ctrl, storeMap } = makeCtrl({ phone: false, budgetTier: 'desktop', tier: 'high', dpr: 1, cssW: 1920, cssH: 1080 })
      assert.equal(ctrl.graphics.resolution.get().auto, true)
      assert.equal(pacing.governor.role, 'drive')

      // Selecting 'native' preset while Dynamic Resolution is ON keeps governor active and allows [0.80, 1.00].
      ctrl.graphics.upscaler.setPreset('native')
      assert.equal(ctrl.graphics.resolution.get().auto, true, 'Dynamic Resolution ON stays ON after setPreset(native)')
      assert.equal(pacing.governor.role, 'drive')
      assert.equal(pacing.governor.pinned, false)
      assert.equal(ctrl.graphics.upscaler.get().preset, 'native')
      // Drive scale to 1.0 first under light load.
      for (let i = 0; i < 180; i++) {
        if (i % 3 === 0) pacing.governor.sample(ctrl.scale, 5 * ctrl.scale * ctrl.scale, 3, 5 * ctrl.scale * ctrl.scale + 3)
        ctrl.steer(16.67, 16.67, false, 4, false, 4)
      }
      assert.equal(ctrl.scale, 1.0, 'light load climbs to native 1.0')
      // Now apply sustained heavy load (26 ms at 1.0) so all 7 optional passes shed FIRST, then scale clamps at 0.80 (never 0.50!).
      let firstShedScale = null
      let minScaleSeen = 1.0
      for (let i = 0; i < 240; i++) {
        const s = ctrl.scale
        const ms = 6 + 22 * s * s - 0.5 * pacing.governor.shed
        if (i % 3 !== 0) pacing.governor.sample(s, 22 * s * s, 6, ms)
        ctrl.steer(16.67, Math.max(16.67, ms), false, 4, false, 4)
        if (firstShedScale === null && pacing.governor.shed > 0) firstShedScale = ctrl.scale
        minScaleSeen = Math.min(minScaleSeen, ctrl.scale)
      }
      assert.equal(firstShedScale, 1.0, `optional passes shed FIRST before scaling down (scale at first shed: ${firstShedScale})`)
      assert.equal(pacing.governor.shed, QUALITY_STEPS.length, 'all optional passes shed under sustained heavy load')
      assert.ok(minScaleSeen >= CRISP_DESKTOP_MIN_SCALE - 1e-6, `desktop scale never drops below crisp floor ${CRISP_DESKTOP_MIN_SCALE} (saw ${minScaleSeen})`)

      // Selecting 'quality' (0.67) while Dynamic Resolution is ON keeps governor active (never 'off') and caps ceiling at 0.67.
      ctrl.graphics.upscaler.setPreset('quality')
      assert.equal(ctrl.graphics.resolution.get().auto, true, 'setPreset(quality) keeps Dynamic Resolution ON')
      assert.equal(pacing.governor.role, 'drive', 'setPreset(quality) does NOT disable governor')
      assert.equal(ctrl.graphics.upscaler.get().preset, 'quality')
      assert.equal(ctrl.scale, 0.67)
      // Reload preserves auto: true + preset: 'quality' with active governor.
      const savedRes = readResolutionPrefs(JSON.parse(storeMap.get('village.resolution')))
      const savedUp = JSON.parse(storeMap.get('village.upscaler'))
      const reloaded = makeCtrl({ phone: false, budgetTier: 'desktop', tier: 'high', dpr: 1, cssW: 1920, cssH: 1080, savedRes, savedUp })
      reloaded.ctrl.keptGraphics()
      assert.equal(reloaded.ctrl.graphics.resolution.get().auto, true, 'reload preserves Dynamic Resolution ON with preset ceiling')
      assert.equal(pacing.governor.role, 'drive')
      assert.equal(reloaded.ctrl.graphics.upscaler.get().preset, 'quality')
      assert.equal(reloaded.ctrl.scale, 0.67)
    }

    // 3. 3x DPR Phone (iPhone 17 Pro Max 440x956 @ 3x DPR, med tier): crisp ~1.30-1.44M px + RCAS, sheds active passes first, never 0.5x mush.
    {
      const { ctrl } = makeCtrl({ phone: true, budgetTier: 'phone', tier: 'med', dpr: 3, cssW: 440, cssH: 956, canTime: false })
      assert.equal(ctrl.activeMaxCanvasPixels, PHONE_MED_MAX_CANVAS_PIXELS, 'phone med caps backing canvas at 1.44M px')
      assert.ok(ctrl.taaSharpness > 0, `phone med keeps RCAS sharpening active (got ${ctrl.taaSharpness})`)
      assert.equal(pacing.governor.role, 'drive')
      assert.equal(pacing.governor.floor, CRISP_PHONE_MED_MIN_SCALE, 'phone med floor stays at 0.95 (~1.30M px)')

      // 3a. Dynamic ('auto'): under moderate 30 fps load (33.3 ms), sheds active passes FIRST while holding 1.0,
      //     then holds the crisp 0.95 floor (~1.30M px) without triggering emergency escape.
      let shedBeforeScaleDrop = false
      let minPhoneScale = 1.0
      for (let i = 0; i < 240; i++) {
        ctrl.steer(16.67, 33.33, false, 4, false, 4)
        if (pacing.governor.shed > 0 && ctrl.scale >= 1.0 - 1e-6) shedBeforeScaleDrop = true
        minPhoneScale = Math.min(minPhoneScale, ctrl.scale)
      }
      assert.equal(shedBeforeScaleDrop, true, 'phone sheds active optional passes FIRST before scaling down')
      assert.ok(ctrl.shedding('sunTilesHalfShare') && ctrl.shedding('lightsBudget'), 'phone med sheds real active passes (sunTilesHalfShare, lightsBudget)')
      assert.equal(pacing.governor.emergency, false, 'moderate 30 fps load keeps crisp floor without emergency escape')
      assert.ok(minPhoneScale >= CRISP_PHONE_MED_MIN_SCALE - 1e-6, `phone crisp floor holds >= ${CRISP_PHONE_MED_MIN_SCALE} at 30 fps (saw ${minPhoneScale})`)
      const renderedPx = Math.round(PHONE_MED_MAX_CANVAS_PIXELS * minPhoneScale * minPhoneScale)
      assert.ok(renderedPx >= 1_290_000 && renderedPx <= 1_600_000, `3x DPR phone rendered pixels stay sharp (~1.3-1.6M px, got ${renderedPx})`)

      // Even severe overload may not send an automatic phone profile below its crisp floor.
      for (let i = 0; i < 120; i++) ctrl.steer(16.67, 60, false, 4, false, 4)
      assert.equal(pacing.governor.emergency, false)
      assert.equal(pacing.governor.activeFloor, CRISP_PHONE_MED_MIN_SCALE)
      assert.equal(ctrl.scale, CRISP_PHONE_MED_MIN_SCALE)

      // 3b2. Phone `min` (fastShade, already 480k px capped) does not unlock emergency scaling down into 145k px mush.
      const phoneMin = makeCtrl({ phone: true, budgetTier: 'phone', tier: 'min', dpr: 2, cssW: 1366, cssH: 992, canTime: false })
      for (let i = 0; i < 160; i++) phoneMin.ctrl.steer(16.67, 60, false, 4, false, 4)
      assert.deepEqual(phoneMin.ctrl.engineGraphics.resolution.effective.steps, ['coarseDetail'])
      assert.ok(phoneMin.ctrl.engineGraphics.resolution.effective.marchDetail > QUALITY_SPECS.min.marchDetail)
      assert.equal(pacing.governor.emergency, false, 'phone min (480k px) does not enter emergency scale-down below 0.90')
      assert.ok(phoneMin.ctrl.scale >= 0.9 - 1e-6, `phone min holds 0.90 floor (saw ${phoneMin.ctrl.scale})`)

      // 3b3. #1797: upscaler presets ('performance' 0.50 / 'ultra' 0.35) MUST NEVER push phone `min` below 0.90
      //      or phone non-`min` governed range below EMERGENCY_PHONE_MIN_SCALE (0.90).
      for (const preset of ['performance', 'balanced', 'quality', 'ultra']) {
        phoneMin.ctrl.graphics.upscaler.setPreset(preset)
        assert.equal(phoneMin.ctrl.graphics.resolution.get().auto, true, `phone min stays auto after preset=${preset}`)
        assert.ok(phoneMin.ctrl.scale >= CRISP_PHONE_MIN_SCALE - 1e-6, `phone min refuses ${preset} below ${CRISP_PHONE_MIN_SCALE} (saw ${phoneMin.ctrl.scale})`)
        assert.ok(pacing.governor.floor >= CRISP_PHONE_MIN_SCALE - 1e-6, `phone min floor stays >= ${CRISP_PHONE_MIN_SCALE} (saw ${pacing.governor.floor})`)
      }
      const phoneHighPerf = scaleRangeFor('tsr', 'high', false, true, 0.5)
      assert.ok(phoneHighPerf.min >= EMERGENCY_PHONE_MIN_SCALE - 1e-6 && phoneHighPerf.max >= EMERGENCY_PHONE_MIN_SCALE - 1e-6,
        `phone high governed range clamps above 0.50 mush (min=${phoneHighPerf.min}, max=${phoneHighPerf.max})`)
      // Explicit scales are independent of automatic floors, even in Custom Fast mode and on reload.
      const manual = makeCtrl({ ...landscape, tier: 'high' })
      manual.ctrl.resolve({ scale: 0.5 })
      manual.ctrl.resolve({ features: { fastShade: true } })
      assert.equal(manual.ctrl.scale, 0.5)
      const reload = makeCtrl({ ...landscape, tier: 'min', savedRes: { auto: false, scale: 0.5, setup: 'min', autoDetect: false } })
      reload.ctrl.keptGraphics()
      assert.equal(reload.ctrl.scale, 0.5)
      reload.ctrl.resolve({ auto: true })
      assert.equal(reload.ctrl.scale, CRISP_PHONE_MIN_SCALE)

      // 3c. Selecting 'quality' preset on phone while Dynamic Resolution ON keeps governor active and actively sheds under 20 fps load.
      const phonePreset = makeCtrl({ phone: true, budgetTier: 'phone', tier: 'med', dpr: 3, cssW: 440, cssH: 956, canTime: false })
      phonePreset.ctrl.graphics.upscaler.setPreset('quality')
      assert.equal(phonePreset.ctrl.graphics.resolution.get().auto, true)
      assert.equal(pacing.governor.role, 'drive')
      for (let i = 0; i < 120; i++) phonePreset.ctrl.steer(16.67, 50, false, 4, false, 4)
      assert.ok(pacing.governor.shed > 0, `phone with quality preset actively sheds passes under 20 fps load (got shed=${pacing.governor.shed})`)
      assert.ok(phonePreset.ctrl.shedding('sunTilesHalfShare') && phonePreset.ctrl.shedding('lightsBudget'), 'phone with quality preset sheds real active passes')
    }

    // 4. Hosted Car Podium (`podiumHost: true`): boots pinned at 0.67 ('quality') with governor OFF so showroom lighting never sheds.
    {
      const { ctrl } = makeCtrl({ phone: false, budgetTier: 'desktop', tier: 'high', dpr: 1, cssW: 1920, cssH: 1080, podiumHost: true })
      assert.equal(ctrl.graphics.resolution.get().auto, false, 'podiumHost keeps Dynamic Resolution OFF')
      assert.equal(pacing.governor.role, 'off', 'podiumHost keeps governor pinned off')
      assert.equal(ctrl.graphics.upscaler.get().preset, 'quality', 'podiumHost reports quality preset')
      assert.equal(ctrl.scale, 0.67, 'podiumHost pins scale at 0.67')
      assert.equal(ctrl.engineGraphics.resolution.pinnedReason, 'podium')
      for (let i = 0; i < 240; i++) {
        pacing.governor.sample(28, 16.67, 16)
        ctrl.steer(16.67, 28, false, 4, false, 4)
      }
      assert.equal(pacing.governor.role, 'off', 'podiumHost governor stays off under load')
      assert.equal(pacing.governor.shed, 0, 'podiumHost never sheds showroom lighting passes')
      assert.equal(ctrl.scale, 0.67, 'podiumHost scale stays pinned at 0.67 under load')
    }
  } finally {
    if (prevUsage === undefined) delete globalThis.GPUTextureUsage
    setBudgetTier('desktop')
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf
    if (prevInnerW === undefined) delete globalThis.innerWidth; else globalThis.innerWidth = prevInnerW
    if (prevInnerH === undefined) delete globalThis.innerHeight; else globalThis.innerHeight = prevInnerH
    if (prevDpr === undefined) delete globalThis.devicePixelRatio; else globalThis.devicePixelRatio = prevDpr
  }
})

ok('#1797 phone pacing: streaming takeBudget cap, phone high LOCAL_OCCLUDE=0, and stale gtaoMs reset on tier switch', () => {
  // 1. Phone driving takeBudgetMs stays <= 1.5 ms (desktop scales up to 3.25 ms), and drainPendingTakes honors urgentTakeBudgetMs.
  assert.equal(worldTakeBudgetMs(0, 0, true), 1.0)
  assert.equal(worldTakeBudgetMs(30, 200, true), 1.5)
  assert.equal(worldTakeBudgetMs(30, 200, false), 3.25)
  {
    let fakeNow = 100
    const origNow = performance.now
    performance.now = () => fakeNow
    try {
      const fakeWorld = {
        levels: [{}],
        pendingTakes: Array.from({ length: 5 }, (_, i) => ({ level: 0, sx: i, sz: 0, words: new Uint32Array(16) })),
        pendingTakeHead: 0,
        takeBudgetMs: 1.5,
        urgentTakeBudgetMs: 2.0,
        uploadBudgetBytes: 1 << 20,
        frameUploadBytes: 0,
        streamHint: { eye: [0, 0, 0], dir: [1, 0], speed: 20 },
        turnBurstActive: false,
        hasFrustum: false,
        paged: null,
        road: new Map(),
        isNearL0Ring: () => true,
        columnInFrustum: () => true,
        protectedColumn: () => true,
        applyAnswer: () => { fakeNow += 1.0 },
      }
      const drainedPhone = World.prototype.drainPendingTakes.call(fakeWorld, fakeWorld.takeBudgetMs)
      assert.equal(drainedPhone, 2, `phone urgent drainPendingTakes must stop at urgentTakeBudgetMs=2.0 ms (drained ${drainedPhone}, not 5)`)
    } finally {
      performance.now = origNow
    }
  }

  // 2. Phone `high` has activeFeatures.gi=true but qualitySpecFor('high', true).gi=false -> local-light quality must be 'medium' (LOCAL_OCCLUDE=0).
  const seenQualities = []
  let activeSpecNow = qualitySpecFor('high', true)
  const localLights = createLocalLights({
    core: { world_kind: () => 0 },
    pose: { x: 0, y: 50, z: 0 },
    march: {
      lights: 1,
      rain: 0,
      day: 0,
      localLights: {
        beginFrame: (_v, _ax, _ay, _az, q) => { seenQualities.push(q) },
        finishFrame: () => {},
        clear: () => {},
        addPoint: () => {},
        addSpot: () => {},
      },
    },
    off: new Set(),
    started: 0,
    features: { lights: () => {} },
    getPlayHooks: () => null,
    getActiveFeatures: () => ({ fastShade: false, gi: true }),
    getActiveSpec: () => activeSpecNow,
    getInteriorSys: () => null,
    getPodiumActive: () => false,
    getStreetLife: () => null,
    getFalling: () => null,
    getSmoke: () => null,
    getPillars: () => null,
    getClusterLightsEnabled: () => true,
  })
  const view = { eye: [0, 50, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  localLights.updateLocalLights(view, 0)
  activeSpecNow = qualitySpecFor('high', false)
  localLights.updateLocalLights(view, 0)
  assert.deepEqual(seenQualities, ['medium', 'high'], 'phone high must select medium local-light quality (LOCAL_OCCLUDE=0), desktop high selects high')

  // 3. Switching high -> min clears stale gtaoMs when gtaoRan becomes false without attributing any part of the span to shade.
  const sceneRenderer = { giMs: 0, giCascadeMs: 0, giTraceMs: 0, giSvgfMs: 0 }
  const gpuTimes = createGpuTimes({
    deps: {
      query: new URLSearchParams('framecost=0'),
      gpu: { canTime: true, adapter: { info: {} }, faults: { note: () => {} } },
      device: {},
      isLost: () => false,
      pacing,
      clocked: false,
      report: { notes: [] },
      getSceneRenderer: () => sceneRenderer,
      fixedGpuMs: () => 0,
    },
    clock: { busy: false, read: {} },
    sunRoom: { tileMs: 0.5 },
    onReadbackDone: () => {},
  })
  assert.equal(gpuTimes.snapshotGpuPassMs().marchSpan, null, 'no march sample before the first readback')
  const words = new BigUint64Array(18)
  words[0] = 0n; words[1] = 10_000_000n // 10 ms marchMs
  words[6] = 0n; words[7] = 2_000_000n  // 2 ms gtaoMs
  gpuTimes.sample.phase = 0
  gpuTimes.sample.gtaoRan = true
  gpuTimes.readbackOptions.onWords(words)
  assert.ok(gpuTimes.gtaoMs > 1.5, `gtaoMs recorded when gtaoRan=true (got ${gpuTimes.gtaoMs})`)
  const sample = gpuTimes.snapshotGpuPassMs()
  assert.equal(sample.mode, 'clock')
  assert.equal(sample.marchSpan, sample.marchMs)
  assert.equal(sample.marchSpan, gpuTimes.gpuMs, 'GTAO is nested in the smoothed march span')
  assert.equal(sample.gtao, 2)
  for (const key of ['marchShade', 'marchVis', 'water', 'heroMesh', 'glow', 'gi', 'taa', 'overlays', 'other']) {
    assert.equal(sample[key], null, key + ' was never timed')
  }
  gpuTimes.sample.windowed = true
  words[2] = words[1]; words[3] = 15_000_000n
  gpuTimes.readbackOptions.onWords(words)
  const windowed = gpuTimes.snapshotGpuPassMs()
  assert.equal(windowed.overlays, null, 'a second march is not an overlay sample')
  assert.equal(windowed.totalGpuMs, windowed.marchSpan, 'second march counted once')
  assert.equal(windowed.totalGpuMs, gpuTimes.computeTotalGpuMs())
  // Light and fog carried from the frame before were not timed (#2590): what they were measured at stays, and the words left by another phase are not theirs.
  Object.assign(gpuTimes.sample, { froxelFogRan: true, giRan: true })
  words[16] = 0n; words[17] = 1_000_000n
  gpuTimes.readbackOptions.onWords(words)
  assert.equal(gpuTimes.froxelFogMs, 1)
  Object.assign(gpuTimes.sample, { fogCarried: true, froxelFogRan: false })
  gpuTimes.readbackOptions.onWords(words)
  assert.equal(gpuTimes.froxelFogMs, 1, 'carried fog keeps its time')
  gpuTimes.sample.fogCarried = false
  for (const phase of [1, 2]) {
    Object.assign(gpuTimes.sample, { phase, giCarried: true })
    sceneRenderer.giMs = sceneRenderer.giCascadeMs = 3
    gpuTimes.readbackOptions.onWords(words)
    assert.deepEqual([sceneRenderer.giMs, sceneRenderer.giCascadeMs], [3, 3], `carried light in phase ${phase} keeps its time`)
  }
  Object.assign(gpuTimes.sample, { phase: 0, giCarried: false })
  // Now switch to min where gtaoRan=false: stale gtaoMs must reset to 0 immediately.
  gpuTimes.sample.gtaoRan = false
  gpuTimes.readbackOptions.onWords(words)
  assert.equal(gpuTimes.gtaoMs, 0, 'gtaoMs resets to 0 when gtaoRan=false')
  assert.equal(gpuTimes.snapshotGpuPassMs().gtao, null, 'snapshotGpuPassMs().gtao reports null after switching off GTAO')
})

await okAsync('#1733 phone orientation refit: boot honors pinned scale, rotation drains GPU queue before exact re-fit, and background trim releases targets', async () => {
  const prevWin = globalThis.window
  const prevDpr = globalThis.devicePixelRatio
  const prevTexUsage = globalThis.GPUTextureUsage
  const prevNow = performance.now.bind(performance)
  let fakeNow = 1000
  performance.now = () => fakeNow
  globalThis.GPUTextureUsage = globalThis.GPUTextureUsage ?? {
    COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
  }
  const laid = { w: 440, h: 764 }
  const canvas = { width: 1, height: 1 }
  let releaseCalls = 0
  let destroyedTextures = 0
  let createdTextures = 0
  let resolveDrain = null
  const mockDevice = {
    createTexture({ size }) {
      createdTextures++
      return {
        width: size[0],
        height: size[1],
        createView: () => ({}),
        destroy: () => { destroyedTextures++ },
      }
    },
    queue: {
      onSubmittedWorkDone: () => new Promise((r) => { resolveDrain = r }),
    },
  }
  const gpu = { device: mockDevice, format: 'bgra8unorm', sceneFormat: 'rg11b10ufloat' }
  const events = []
  try {
    globalThis.devicePixelRatio = 3
    globalThis.window = { innerWidth: 440, innerHeight: 764 }
    setBudgetTier('phone')
    const features = qualityFeaturesOf('med', true)
    const ctrl = createGraphicsSettings({
      query: new URLSearchParams(),
      canvas,
      laid,
      gpu,
      device: mockDevice,
      march: { detail: 2, fastShade: false, autotile: true, setGtao: () => {}, setMirrors: () => {}, setFoliageWarp: () => {}, setMotionBlur: () => {}, setEnvProbeSize: () => {} },
      farModel: { detail: 2, fineDetail: false },
      over: { notice: () => {} },
      pacing,
      off: new Set(),
      phone: true,
      budgetTier: 'phone',
      hasCompute: true,
      stageWorkbench: false,
      podiumHost: false,
      eagerAll: false,
      adapterHints: { vendor: 'apple', architecture: '', description: '', canF16: true, hasCompute: true, isAppleMobileWebKit: true },
      bootAuto: { memoryTier: 'constrained', fingerprint: 'test-1733', rates: { marchMpMs: 0.85, bwMpMs: 0.45, source: 'probe' }, probed: true },
      bootDisplay: { cssWidth: 440, cssHeight: 764, dpr: 2, refreshHz: 60 },
      bootTier: 'med',
      bootFeatures: features,
      initialAutoTier: 'med',
      hasExplicitTier: false,
      hasSavedTier: true,
      savedResPrefs: { auto: false, scale: 0.67 },
      savedLegacyGfx: null,
      savedUpPrefs: null,
      initialActiveMaxCanvasPixels: PHONE_MED_MAX_CANVAS_PIXELS,
      initialUpscaleMode: 'tsr',
      initialTaaEnabled: true,
      initialTaaSharpness: 0.34,
      initialUserSetUpscale: false,
      initialUserSetSharpness: false,
      initialUserSetMotionBlur: false,
      storage: { getItem: () => null, setItem: () => {} },
      getTelemetry: () => ({ event: (kind, data) => events.push({ kind, data }) }),
      getSettingsOpen: () => false,
      getNearPainted: () => true,
      getFirstDrawn: () => true,
      isLost: () => false,
      setPaused: () => {},
      getWorkCpuMs: () => 4,
      getFlags: () => 0,
      setFlags: () => {},
      getGiOverride: () => null,
      getRestirOverride: () => null,
      getTaaPass: () => null,
      getTaaFailed: () => false,
      ensureTaa: () => {},
      resetTaa: () => {},
      getDynShadowsEnabled: () => false,
      setDynShadowsEnabled: () => {},
      getDynShadows: () => null,
      getDynShadowsSize: () => 0,
      ensureDynShadows: () => {},
      getVolCloudsEnabled: () => false,
      setVolCloudsEnabled: () => {},
      getVolClouds: () => null,
      ensureVolClouds: () => {},
      getFroxelFogEnabled: () => false,
      setFroxelFogEnabled: () => {},
      getFroxelFog: () => null,
      ensureFroxelFog: () => {},
      getGiPass: () => null,
      ensureGiPass: () => {},
      getRestirPass: () => null,
      ensureRestirPass: () => {},
      getOpeningPasses: () => [],
      getTaaMs: () => 1,
      getLastFroxelFogActive: () => false,
      getFroxelFogMs: () => 0,
      getLastDynShadowActive: () => false,
      getDynShadowsMs: () => 0,
      getLastVolCloudsActive: () => false,
      getVolCloudsMs: () => 0,
      onReleaseScreenTargets: () => { releaseCalls++ },
    })

    // 1. Portrait boot with pinned 0.67x must allocate [590, 1024], NOT 1.0x [880, 1528].
    const t0 = ctrl.fitOrDrain(true)
    assert.ok(t0, 'boot fit returns offscreen target')
    assert.deepEqual([...t0.allocSize], [590, 1024], `portrait boot honors pinned 0.67x (got ${t0.allocSize})`)
    assert.equal(canvas.width, 880)
    assert.equal(canvas.height, 1528)

    // 2. Rotate to landscape (826x378 -> 1652x756): while settling (< 300ms), no reallocation occurs.
    fakeNow = 2000
    laid.w = 826; laid.h = 378
    const tSettling = ctrl.fitOrDrain(true)
    assert.ok(tSettling && tSettling === t0, 'settling frame keeps existing target')
    assert.equal(releaseCalls, 0)

    // 3. Past RESIZE_SETTLE_MS (300ms): refit destroys old target, invokes onReleaseScreenTargets, drains queue (returns null).
    fakeNow = 2400
    const createdBeforeDrain = createdTextures
    const tDraining1 = ctrl.fitOrDrain(true)
    assert.equal(tDraining1, null, 'phone orientation refit returns null while GPU queue drains')
    assert.equal(releaseCalls, 1, 'onReleaseScreenTargets called before drain')
    assert.equal(destroyedTextures, 2, 'old offscreen color+depth destroyed before drain')
    assert.equal(createdTextures, createdBeforeDrain, 'no new textures allocated before queue drain completes')
    assert.ok(events.some((e) => e.kind === 'targets_grown' && e.data?.refit === true && e.data?.to?.[0] === 1107 && e.data?.to?.[1] === 507))

    // Still draining on next rAF -> still returns null with zero new allocations.
    assert.equal(ctrl.fitOrDrain(true), null)
    assert.equal(createdTextures, createdBeforeDrain)

    // 4. Queue finishes -> next frame allocates exact landscape [1107, 507] (NOT 1107x1528 union square).
    resolveDrain()
    await Promise.resolve()
    await Promise.resolve()
    const tLandscape = ctrl.fitOrDrain(true)
    assert.ok(tLandscape, 'post-drain fit returns fresh landscape target')
    assert.deepEqual([...tLandscape.allocSize], [1107, 507], `exact landscape alloc (got ${tLandscape.allocSize})`)
    assert.equal(canvas.width, 1652)
    assert.equal(canvas.height, 756)

    // 5. Background hide trim releases offscreen target + downstream passes cleanly.
    ctrl.releaseScreenTargets()
    assert.equal(ctrl.target, null)
    assert.equal(releaseCalls, 2)
    ctrl.destroy()
  } finally {
    performance.now = prevNow
    globalThis.window = prevWin
    globalThis.devicePixelRatio = prevDpr
    if (prevTexUsage === undefined) delete globalThis.GPUTextureUsage
    else globalThis.GPUTextureUsage = prevTexUsage
  }
})

pacing.destroy()
console.log(`graphics-setup: ${n} checks passed`)
