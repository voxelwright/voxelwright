// The Graphics preset (#704, page/graphics-setup.ts): Quality, Performance and Custom as the page's pacing feature has
// them, with no GPU and no page.
//   - choosing a preset sets its mode's lock and puts its values back (Graphics quality High, the full film shutter, dynamic resolution on);
//   - a control only Custom shows, used on Quality or Performance, makes it Custom with what it had (the lock included), so nothing jumps;
//   - Custom's frame-rate limit and Max FPS: Match display draws every refresh; a typed limit is held at or under;
//   - what is kept, and what the old frame rate (30, 60, Max FPS) becomes; `?mode=` over the kept choice; the engineer's frame rate (--bench).
//
//   node test/graphics-setup.mjs
import assert from 'node:assert/strict'

const { pacingFeature: pacing } = await import('../page/features/pacing.ts')
const { createGraphicsSetup } = await import('../page/graphics-setup.ts')
const { readResolutionPrefs } = await import('../page/perf-mode.ts')
const { LEVEL_SHED, levelSheds } = await import('../page/graphics-setup.ts')
const { QUALITY_STEPS } = await import('../page/res-governor.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log(`ok ${n} ${name}`) }
const frames = (hz, seconds, t = 0) => { for (let i = 0; i < hz * seconds; i++) pacing.due((t += 1000 / hz)); return t }

/** A page: the pacing feature at 165 Hz, a record of the picture's values and of what was kept. */
const page = (first) => {
  const blur = []
  pacing.destroy()
  pacing.init({ tier: 'desktop', blur: (s) => blur.push(s), storage: null, display: {} })
  frames(165, 3)
  const picture = { level: 'high', dynamic: true, upscaler: 'tsr', kept: 0, saved: [], told: [] }
  const choice = createGraphicsSetup({
    pacing,
    level: (l, keep) => { picture.level = l; picture.keep = keep },
    dynamicResolution: () => { picture.dynamic = true },
    upscaler: () => { picture.upscaler = 'tsr' },
    changed: (s) => picture.told.push(s),
  }, () => { picture.kept++; picture.saved.push(choice.kept()) }, first)
  return { choice, picture, blur }
}

ok('the page opens on Performance, and each preset locks its mode\'s rate on the display, with no frame-rate number chosen', () => {
  const { choice } = page()
  assert.equal(choice.setup, 'performance')
  choice.choose('quality'); assert.equal(pacing.mode, 'quality'); assert.equal(pacing.lockedFps, 33)
  choice.choose('performance'); assert.equal(pacing.mode, 'performance'); assert.equal(pacing.lockedFps, 55)
  assert.equal(choice.choose('nope'), undefined); assert.equal(choice.setup, 'performance', 'not a preset')
})
ok('a preset puts its values back: Graphics quality High, dynamic resolution on, the upscaler, the full film shutter', () => {
  const { choice, picture } = page()
  choice.choose('custom')
  picture.level = 'low'; picture.dynamic = false; picture.upscaler = 'off'; pacing.setMotionBlur(0.2, false)
  choice.choose('quality')
  assert.equal(picture.level, 'high'); assert.equal(picture.dynamic, true); assert.equal(pacing.motionBlur, 1); assert.equal(picture.upscaler, 'tsr', 'the upscaler Custom switched off is not left off behind a preset')
  choice.choose('custom'); picture.level = 'medium'; pacing.setMotionBlur(0.5, false)
  choice.choose('performance')
  assert.equal(picture.level, 'high'); assert.equal(pacing.motionBlur, 1)
})
ok('Custom starts from the preset as it is: its lock, its values; nothing jumps', () => {
  for (const preset of ['quality', 'performance']) {
    const { choice, picture } = page()
    choice.choose(preset)
    const lock = pacing.lockedFps, interval = pacing.interval, level = picture.level, blur = pacing.motionBlur
    choice.choose('custom')
    assert.equal(choice.setup, 'custom')
    assert.equal(pacing.lockedFps, lock); assert.equal(pacing.interval, interval); assert.equal(picture.level, level); assert.equal(pacing.motionBlur, blur)
    assert.deepEqual(choice.limit, { fps: preset === 'quality' ? 30 : 60, from: preset }, 'the limit is the preset\'s own lock')
  }
})
ok('using a control only Custom shows, on Quality or Performance, switches to Custom with the values it had', () => {
  for (const preset of ['quality', 'performance']) {
    const { choice } = page()
    choice.choose(preset)
    const lock = pacing.lockedFps
    choice.custom() // Graphics quality, motion blur, dynamic resolution, its scale, the upscaler: main.ts calls this before each
    assert.equal(choice.setup, 'custom'); assert.equal(pacing.lockedFps, lock)
    choice.custom()
    assert.equal(choice.setup, 'custom'); assert.equal(pacing.lockedFps, lock, 'already Custom: nothing changes')
  }
})
ok('choosing Quality after Custom puts Quality back, including its lock, whatever limit Custom had', () => {
  const { choice } = page()
  choice.choose('custom'); choice.setLimit({ fps: 120 }); assert.equal(pacing.lockedFps, 82.5)
  choice.choose('quality'); assert.equal(pacing.lockedFps, 33); assert.equal(pacing.mode, 'quality')
})
ok('Custom\'s limit: Match display draws every refresh; a rate holds at or under it; the preset\'s lock is the preset\'s until it is set', () => {
  const { choice } = page()
  choice.choose('custom')
  assert.equal(pacing.lockedFps, 55, 'as Performance left it')
  choice.setLimit({ fps: 0 }); assert.equal(pacing.interval, 0); assert.equal(pacing.lockedFps, 165)
  choice.setLimit({ fps: 45 }); assert.ok(Math.abs(pacing.lockedFps - 41.3) < 0.2, `${pacing.lockedFps}`)
  choice.setLimit({ fps: 30 }); assert.ok(Math.abs(pacing.lockedFps - 27.5) < 0.2); assert.equal(pacing.mode, 'quality', 'a limit of 30 or under has the film shutter')
  choice.setLimit({ fps: 60 }); assert.equal(pacing.lockedFps, 55); assert.equal(pacing.mode, 'performance')
  choice.setLimit({ fps: 360 }); assert.ok(Math.abs(pacing.lockedFps - 165) < 0.5, '360 asked of a 165 Hz screen is every refresh')
})
ok('what is kept: the preset, and Custom\'s limit only in Custom; the version is 3', () => {
  const { choice, picture } = page()
  choice.choose('quality')
  assert.deepEqual(picture.saved.at(-1), { v: 3, setup: 'quality' })
  choice.choose('custom'); choice.setLimit({ fps: 100 })
  assert.deepEqual(picture.saved.at(-1), { v: 3, setup: 'custom', limit: { fps: 100 } })
  choice.choose('performance')
  assert.deepEqual(choice.kept(), { v: 3, setup: 'performance' })
  const before = picture.kept
  choice.choose('quality', false); choice.setLimit({ fps: 50 }, false)
  assert.equal(picture.kept, before, 'a visit\'s own choice (?mode=) is not kept')
})
ok('the old frame rate becomes a preset: 30 FPS is Quality, 60 FPS Performance, Max FPS Custom with Match display; and it is applied', () => {
  for (const [old, setup, fps] of [[30, 'quality', 33], [60, 'performance', 55], [0, 'custom', 165]]) {
    const { choice } = page('custom')
    choice.load(readResolutionPrefs({ v: 2, auto: true, scale: 0.7, target: old }))
    assert.equal(choice.setup, setup); assert.equal(pacing.lockedFps, fps, `${old} FPS`)
    if (old === 0) assert.deepEqual(choice.limit, { fps: 0 })
  }
})
ok('a kept Custom comes back as it was, limit included, and a kept preset as the preset', () => {
  const a = page()
  a.choice.choose('custom'); a.choice.setLimit({ fps: 100 })
  const kept = JSON.parse(JSON.stringify(a.picture.saved.at(-1)))
  const b = page()
  b.choice.load(readResolutionPrefs(kept))
  assert.equal(b.choice.setup, 'custom'); assert.deepEqual(b.choice.limit, { fps: 100 })
  assert.ok(Math.abs(pacing.lockedFps - 82.5) < 0.2, `100 on 165 Hz is ${pacing.lockedFps}`)
  const c = page()
  c.choice.load(readResolutionPrefs({ v: 3, setup: 'quality', auto: true }))
  assert.equal(c.choice.setup, 'quality'); assert.equal(pacing.lockedFps, 33)
})
ok('the engineer\'s frame rate (--bench: engine.perf.rate) and `?fps=max` still draw every refresh, as Custom, Match display', () => {
  const { choice } = page()
  choice.setEngineerRate(0)
  assert.equal(choice.setup, 'custom'); assert.equal(pacing.interval, 0); assert.equal(pacing.rate, 0)
  choice.setEngineerRate(30); assert.equal(choice.setup, 'quality'); assert.equal(pacing.lockedFps, 33)
  choice.setEngineerRate(60); assert.equal(choice.setup, 'performance')
  const m = page(); m.choice.choose('custom', false); m.choice.setLimit({ fps: 0 }, false)
  assert.equal(pacing.interval, 0); assert.equal(m.picture.kept, 0, '?fps=max is for this visit')
})
ok('`?mode=` is the preset for the visit over the kept one, and the telemetry hears each change', () => {
  const { choice, picture } = page()
  choice.load(readResolutionPrefs({ v: 3, setup: 'custom', limit: { fps: 100 } }))
  choice.choose('quality', false)
  assert.equal(choice.setup, 'quality'); assert.equal(pacing.lockedFps, 33)
  assert.deepEqual(picture.told, ['quality'])
})

ok('nothing kept is the Performance preset with its own values (an older build\'s kept Low or blur is not left under that label); the address is for the visit', () => {
  const { choice, picture } = page('custom')
  picture.level = 'low'; pacing.setMotionBlur(0.3, false)
  choice.load(null)
  assert.equal(choice.setup, 'performance'); assert.equal(picture.level, 'high'); assert.equal(pacing.motionBlur, 1); assert.equal(pacing.lockedFps, 55)
  const q = (o) => ({ get: (k) => o[k] ?? null })
  choice.address(q({ mode: 'quality' })); assert.equal(choice.setup, 'quality'); assert.equal(pacing.lockedFps, 33)
  choice.address(q({ mode: 'turbo' })); assert.equal(choice.setup, 'quality', 'not a mode')
  choice.address(q({ fps: 'max' })); assert.equal(choice.setup, 'custom'); assert.equal(pacing.lockedFps, 165); assert.deepEqual(choice.limit, { fps: 0 })
  assert.equal(picture.kept, 0, 'none of it is kept')
  choice.load(readResolutionPrefs({ v: 3, setup: 'custom', limit: { fps: 100 } })); choice.address(q({ mode: 'performance' }))
  assert.equal(choice.setup, 'performance', '?mode= over a kept Custom')
})

ok('Graphics quality holds governor quality steps shed: Low all seven, Medium the fog\'s, High none', () => {
  assert.deepEqual([...QUALITY_STEPS], ['fogHalfRate', 'giHalfRate', 'giFarLean', 'sunTilesHalfShare', 'lightsBudget', 'restirOff', 'giOff'], 'the steps, cheapest to lose first')
  const shed = (level) => QUALITY_STEPS.filter((step) => levelSheds(level, step))
  assert.deepEqual(shed('low'), ['fogHalfRate', 'giHalfRate', 'giFarLean', 'sunTilesHalfShare', 'lightsBudget', 'restirOff', 'giOff'])
  assert.deepEqual(shed('medium'), ['fogHalfRate'])
  assert.deepEqual(shed('high'), [])
  assert.deepEqual(LEVEL_SHED, { low: 7, medium: 1, high: 0 })
})

pacing.destroy()
console.log(`graphics-setup: ${n} checks passed`)
