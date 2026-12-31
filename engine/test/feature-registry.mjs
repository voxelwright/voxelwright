// The page's feature registry (#661, feature-registry.ts) and the features that wire the racing systems into the
// running game: pacing (Quality and Performance, perf-mode.ts), tyre rubber (decals.ts `tireSkid`), the racing mix
// (sound/mixer.ts) and the Race Tuner's appliers (living.ts `DriveTune`, march `neonGain`, mixer `scale`).
//
//   1. Phases: a feature lands only in the phases it defines; each phase runs in manifest order; fixed steps run
//      `frame.steps` times before the ticks; start twice throws; destroy runs in reverse and survives a throw.
//   2. Pacing: the Frame rate locks drawing (60 by default, 30 is Quality with the 180 degree blur, 0 every refresh);
//      Motion blur is its own kept switch; reduced motion holds the blur at zero; the fixed step writes 120 Hz steps.
//   3. Tyre rubber: a slide is stamped in pieces of STEP cells, a jump or a pause starts afresh, a lift stops it.
//   4. Racing mix: the Zone follows the world rate with a gap; a hard crash at speed with a siren on is a smash, not
//      without one; the tuner's Audio ducking scales the mixer's depth (0 never ducks).
//   5. Handling: the steering curve and the drift bias's handbrake.
//
//   node engine/test/feature-registry.mjs
import assert from 'node:assert/strict'

const { FeatureRegistry, emptyFrame } = await import('../page/feature-registry.ts')
const { pacingFeature, watchDisplay } = await import('../page/features/pacing.ts')
const { createRubberLayer, STEP, GAP, QUIET_MS } = await import('../page/features/tire-rubber.ts')
const { racingMixFeature, inZone, ZONE_ON, ZONE_OFF } = await import('../page/features/racing-mix.ts')
const { mixer, TIER } = await import('../page/sound/mixer.ts')
const { curveSteer, driftRise, DEFAULT_DRIVE_TUNE } = await import('../page/living.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log(`ok ${n} ${name}`) }

ok('phases run in manifest order, only for features that define them', () => {
  const log = []
  const mk = (id, hooks) => ({ id, init: () => log.push(`init ${id}`), destroy: () => log.push(`destroy ${id}`), ...hooks })
  const a = mk('a', { onTick: () => log.push('tick a'), onStep: (dt) => log.push(`step a ${dt}`) })
  const b = mk('b', { onLights: (sink) => log.push(`lights b ${sink}`), onOverlay: () => log.push('overlay b') })
  const c = mk('c', { onTick: () => log.push('tick c'), destroy: () => { throw new Error('boom') } })
  const frame = emptyFrame()
  const reg = new FeatureRegistry([a, b, c], { frame, perf: { tier: 'desktop', mode: 'performance', profile: null } })
  reg.start('c', undefined); reg.start('a', undefined); reg.start('b', undefined)
  assert.throws(() => reg.start('a', undefined), /already started/)
  assert.throws(() => reg.get('nope'), /no feature/)
  log.length = 0
  frame.steps = 2; frame.stepDt = 0.5
  reg.tick(); reg.lights('sink'); reg.overlay()
  assert.deepEqual(log, ['step a 0.5', 'step a 0.5', 'tick a', 'tick c', 'lights b sink', 'overlay b'])
  log.length = 0
  const warn = console.warn; console.warn = () => {}
  try { reg.destroy() } finally { console.warn = warn }
  assert.deepEqual(log, ['destroy b', 'destroy a'])
  log.length = 0
  reg.tick(); reg.lights('x'); reg.overlay()
  assert.deepEqual(log, [], 'nothing runs after destroy')
  assert.throws(() => new FeatureRegistry([a, a], { frame, perf: null }), /twice/)
})

ok('dynamically registered features preserve canonical order and prevent double-start', () => {
  const log = []
  const mk = (id) => ({ id, init: () => log.push(`init ${id}`), onTick: () => log.push(`tick ${id}`), destroy: () => log.push(`destroy ${id}`) })
  const a = mk('a'), b = mk('b'), c = mk('c')
  const frame = emptyFrame()
  const reg = new FeatureRegistry([a, c], { frame, perf: { tier: 'desktop', mode: 'performance', profile: null } }, ['a', 'b', 'c'])
  reg.start('c', undefined)
  assert.equal(reg.has('b'), false)
  reg.registerAndStart(b, undefined)
  assert.equal(reg.has('b'), true)
  assert.equal(reg.started('b'), true)
  reg.start('a', undefined)
  assert.throws(() => reg.registerAndStart(b, undefined), /already started/)
  log.length = 0
  reg.tick()
  assert.deepEqual(log, ['tick a', 'tick b', 'tick c'])
})

ok('Performance climbs over its lock on a desk and not on a phone, and a limit is not climbed over (#2590)', () => {
  const drawnAt = (tier, limit) => {
    pacingFeature.init({ tier, blur: () => {}, storage: null })
    if (limit) pacingFeature.setLimit(limit)
    let drawn = 0, last = 0
    for (let i = 1; i <= 120 * 12; i++) {
      const t = i * 1000 / 120
      if (!pacingFeature.due(t)) continue
      pacingFeature.worked(t, 2, 3, t - last); last = t
      if (i > 120 * 10) drawn++
    }
    assert.equal(pacingFeature.limited, Boolean(limit))
    return Math.round(drawn / 2)
  }
  assert.equal(drawnAt('desktop'), 120)
  assert.equal(drawnAt('phone'), 60, 'a phone keeps its lock')
  assert.equal(drawnAt('desktop', 60), 60, 'a limit is what was asked for')
})

ok('the frame rate locks drawing and sets the mode; motion blur is its own kept strength', () => {
  const blur = []
  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  const drawnOf = (hz) => { let drawn = 0; for (let i = 0; i < hz * 2; i++) if (pacingFeature.due(i * (1000 / hz))) drawn++; return drawn }
  pacingFeature.init({ tier: 'desktop', blur: (s, px) => blur.push([s, px]), storage })
  assert.equal(pacingFeature.rate, 60, '60 by default')
  assert.equal(pacingFeature.mode, 'performance')
  assert.deepEqual(blur.at(-1), [0.25, 20], 'a 90 degree shutter above 30')
  // (The refresh is measured from the timestamps: the first 16 are on the 60 Hz assumed, so one more frame is drawn.)
  assert.ok(Math.abs(drawnOf(120) - 120) <= 1, 'a 120 Hz screen at 60 draws every other refresh')
  assert.equal(pacingFeature.refreshHz, 120)
  assert.equal(pacingFeature.lockedFps, 60)
  pacingFeature.setRate(30)
  assert.equal(pacingFeature.mode, 'quality')
  assert.equal(pacingFeature.profile.targetFps, 30)
  assert.deepEqual(blur.at(-1), [0.5, 32], 'a 180 degree shutter at 30')
  assert.equal(drawnOf(60), 60, '120 refreshes at 60 Hz, 60 drawn')
  const frame = emptyFrame()
  pacingFeature.advance(1000 / 30, frame)
  assert.equal(frame.steps, 4, 'a desktop sim runs 120 Hz: 4 steps in a 30 fps frame')
  assert.ok(Math.abs(frame.stepDt - 1 / 120) < 1e-12)
  pacingFeature.setMotionBlur(0.5)
  assert.deepEqual(blur.at(-1), [0.25, 32], 'half the 180 degree shutter at 30')
  assert.equal(store.get('vw.motionblur'), '0.5', 'the strength is kept')
  pacingFeature.setMotionBlur(7)
  assert.equal(pacingFeature.motionBlur, 1, 'clamped to 1')
  assert.deepEqual(blur.at(-1), [0.5, 32])
  pacingFeature.setMotionBlur(0)
  assert.equal(blur.at(-1)[0], 0, 'Motion blur 0 is off')
  assert.equal(store.get('vw.motionblur'), '0', 'zero is kept')
  pacingFeature.setRate(0)
  assert.equal(pacingFeature.mode, 'performance')
  assert.equal(blur.at(-1)[0], 0, 'zero stays zero across a rate change')
  assert.equal(drawnOf(60), 120, 'Max draws every refresh')
  pacingFeature.setMode('quality')
  assert.equal(pacingFeature.rate, 30, '?mode=quality is the Quality rate')
  pacingFeature.setMode('performance')
  assert.equal(pacingFeature.rate, 60, '?mode=performance is near 60, a lock, not every refresh (#704)')
  // On a 165 Hz screen (one meter across rates): Quality is 33 fps (5 refreshes), Performance 55 (3).
  let t = 10_000
  for (let i = 0; i < 165; i++) pacingFeature.due((t += 1000 / 165))
  assert.equal(pacingFeature.lockedFps, 55)
  assert.ok(Math.abs(pacingFeature.interval - 3000 / 165) < 0.02)
  pacingFeature.setMode('quality')
  assert.equal(pacingFeature.lockedFps, 33)
  assert.ok(Math.abs(pacingFeature.refreshMs - 1000 / 165) < 0.02)
  pacingFeature.destroy()
  pacingFeature.init({ tier: 'tablet', rate: 60, blur: (s, px) => blur.push([s, px]), reducedMotion: () => true, storage })
  assert.equal(pacingFeature.motionBlur, 0, 'the kept strength')
  pacingFeature.setMotionBlur(1, false)
  assert.equal(blur.at(-1)[0], 0, 'reduced motion holds the blur at zero with the strength at full')
  assert.equal(store.get('vw.motionblur'), '0', 'keep=false does not store')
  pacingFeature.destroy()
  store.set('vw.motionblur', 'off')
  pacingFeature.init({ tier: 'desktop', blur: () => {}, storage })
  assert.equal(pacingFeature.motionBlur, 0, 'an old off is 0')
  pacingFeature.destroy()
  store.set('vw.motionblur', 'on')
  pacingFeature.init({ tier: 'desktop', blur: () => {}, storage })
  assert.equal(pacingFeature.motionBlur, 1, 'an old on is 1')
  pacingFeature.destroy()
  store.delete('vw.motionblur')
  pacingFeature.init({ tier: 'desktop', blur: () => {}, storage })
  assert.equal(pacingFeature.motionBlur, 1, 'full by default')
  pacingFeature.destroy()
})

ok('tyre rubber is stamped in STEP-cell pieces, and never across a jump or a pause', () => {
  const stamps = []
  const layer = createRubberLayer((s) => stamps.push(s))
  let t = 0
  for (let x = 0; x <= 60; x += 3) layer.lay(0, [x, 0, 0], 0.5, (t += 16))
  assert.equal(stamps.length, Math.floor(60 / STEP))
  for (const s of stamps) assert.ok(s.to[0] - s.from[0] >= STEP && s.to[0] - s.from[0] < STEP + 3)
  for (let i = 1; i < stamps.length; i++) assert.equal(stamps[i].from[0], stamps[i - 1].to[0], 'pieces join')
  assert.ok(stamps[0].slip === 0.5 && stamps[0].strength > 0.4)
  const before = stamps.length
  layer.lay(0, [60 + GAP + 10, 0, 0], 0.5, (t += 16))
  layer.lay(0, [60 + GAP + 10 + STEP, 0, 0], 0.5, (t += QUIET_MS + 1))
  assert.equal(stamps.length, before, 'a jump and then a pause each start afresh')
  layer.lift(0)
  layer.lay(0, [60 + GAP + 10 + 2 * STEP, 0, 0], 0.5, (t += 16))
  assert.equal(stamps.length, before, 'a lifted wheel starts afresh')
  layer.lay(1, [NaN, 0, 0], 1, t); layer.lay(9, [0, 0, 0], 1, t)
  assert.equal(stamps.length, before, 'a bad place or wheel is ignored')
})

ok('the Zone follows the world rate with a gap, and a smash needs speed, force and a siren', () => {
  assert.equal(inZone(false, ZONE_ON - 0.01), true)
  assert.equal(inZone(true, (ZONE_ON + ZONE_OFF) / 2), true)
  assert.equal(inZone(true, ZONE_OFF + 0.01), false)
  const events = []
  const target = { dispatchEvent: (e) => { events.push([e.type, e.detail]); return true } }
  const mx = mixer()
  let siren = false
  racingMixFeature.init({ mixer: () => mx, pursuit: () => siren, target })
  const frame = emptyFrame()
  frame.worldRate = 0.4
  racingMixFeature.onTick(0.016, frame)
  frame.worldRate = 0.7
  racingMixFeature.onTick(0.016, frame)
  frame.worldRate = 1
  racingMixFeature.onTick(0.016, frame)
  frame.worldRate = 0
  racingMixFeature.onTick(0.016, frame)
  assert.deepEqual(events, [['voxelwright:zone', { active: true }], ['voxelwright:zone', { active: false }]], 'a frozen world is not the Zone')
  events.length = 0
  frame.worldRate = 1; frame.driving = { kmh: 80, slip: 0, drifting: false }
  racingMixFeature.onTick(0.016, frame)
  assert.equal(racingMixFeature.crash(0.9), false, 'no siren, no pursuit')
  siren = true
  assert.equal(racingMixFeature.crash(0.3), false, 'too soft')
  assert.equal(racingMixFeature.crash(0.9), true)
  assert.equal(events.at(-1)[0], 'voxelwright:pursuit-breaker-smash')
  frame.driving = { kmh: 20, slip: 0, drifting: false }
  racingMixFeature.onTick(0.016, frame)
  assert.equal(racingMixFeature.crash(0.9), false, 'too slow')
  racingMixFeature.duckScale = 0
  assert.equal(mx.scale, 0)
  racingMixFeature.destroy()
})

ok('Audio ducking scales the matrix: 1 as written, 0 never ducks, 2 deeper down to the floor', () => {
  const depth = (scale) => {
    const mx = mixer()
    mx.scale = scale
    mx.pulse('pursuitBreakerSmash')
    for (let i = 0; i < 30; i++) mx.step(1 / 60)
    return [20 * Math.log10(mx.gain[TIER.radio]), mx.cutoff[TIER.radio]]
  }
  const [one, oneCut] = depth(1), [zero, zeroCut] = depth(0), [two] = depth(2)
  assert.ok(one < -10, `ducked at 1 (${one.toFixed(1)} dB)`)
  assert.ok(Math.abs(zero) < 1e-6 && zeroCut === 20000, '0 never ducks')
  assert.ok(two < one - 5, `deeper at 2 (${two.toFixed(1)} dB)`)
  assert.ok(oneCut < 20000)
  const mx = mixer(); mx.scale = NaN
  assert.equal(mx.scale, 1)
})

ok('steering curve and drift bias', () => {
  assert.equal(curveSteer(0.5, 1), 0.5)
  assert.equal(curveSteer(-0.5, 2), -0.25)
  assert.equal(curveSteer(1, 2), 1, 'full lock is full lock')
  assert.deepEqual(DEFAULT_DRIVE_TUNE, { tireGrip: 1, driftBias: 0, slideHold: 1, breakThrough: 1, weightBalance: 1, steerCurve: 1, chaseSpring: 1, chaseFov: 0, chaseDistance: 1, chaseHeight: 0, chasePitch: 0, chaseJolt: 1, tyreCues: 1, crashFeel: 1 })
  assert.equal(driftRise(0, 1, 1, 90, 0), 0, 'no bias, no handbrake')
  assert.ok(Math.abs(driftRise(0, 1, 1, 90, 1) - 0.4) < 1e-9, 'full bias, full lock: a light handbrake')
  assert.equal(driftRise(0, 0.2, 1, 90, 1), 0, 'not in a gentle turn')
  assert.equal(driftRise(0, 1, 1, 30, 1), 0, 'not slow')
  assert.equal(driftRise(0, 1, 0, 90, 1), 0, 'not off the throttle')
  assert.ok(Math.abs(driftRise(1, 1, 1, 90, -1) - 0.4) < 1e-9, 'negative bias softens the handbrake at speed')
  assert.equal(driftRise(1, 0, 1, 10, -1), 1, 'a standing burnout keeps its handbrake')
})


// A display's events as a browser has them: `screen` change, `document` fullscreenchange, and a `matchMedia` pixel-ratio query per ratio.
const fakeDisplay = () => {
  const screen = new EventTarget(), doc = new EventTarget(), queries = new Map()
  let ratio = 1, key = '1920x1080@0,0*1'
  const env = {
    screen, document: doc,
    pixelRatio: () => ratio,
    matchMedia: (q) => { const t = new EventTarget(); queries.set(q, t); return t },
    key: () => key,
  }
  return { env, screen, doc, queries, setRatio: (r) => { ratio = r }, setKey: (k) => { key = k } }
}
ok('where the governor finds the mode\'s rate cannot be held, drawing is held to the next whole fraction of the refresh (#941)', () => {
  const blurs = []
  pacingFeature.init({ tier: 'desktop', blur: (strength, maxPx) => blurs.push([strength, maxPx]), storage: null, scaleRange: { min: 0.5, max: 1, quality: 0.67 } })
  const g = pacingFeature.governor, B60 = 1000 / 60
  let t = 0
  /** A second of refreshes offered; returns how many were drawn. */
  const second = () => { let drawn = 0; for (let i = 0; i < 60; i++) if (pacingFeature.due((t += B60))) drawn++; return drawn }
  second() // (the refresh is measured in the first of them)
  assert.equal(second(), 60, 'Performance on 60 Hz draws every refresh')
  assert.equal(pacingFeature.heldFps, 0)
  assert.ok(Math.abs(pacingFeature.slowestMs - 2 * B60) < 0.05, `Quality's lock on 60 Hz is the longest frame it may be held to (${pacingFeature.slowestMs} ms)`)
  // A tile-based GPU whose floor takes two refreshes a frame (a partial clock's readings, every interval late).
  for (let i = 0; i < 400 && !(g.lockMs > 0); i++) {
    if (i % 3 === 0) g.sample(g.scale, 8 * g.scale * g.scale, 2)
    g.frame({ budgetMs: B60, intervalMs: 2 * B60, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: B60, slowestMs: pacingFeature.slowestMs })
  }
  assert.ok(Math.abs(g.lockMs - 2 * B60) < 0.05, `the governor asks for two refreshes a frame (${g.lockMs} ms)`)
  second()
  assert.equal(second(), 30, 'and every other refresh is drawn')
  assert.equal(pacingFeature.heldFps, 30)
  // Held at Quality's lock, the frame has Quality's shutter (180 degrees: half the frame's travel), not Performance's 90.
  assert.deepEqual(blurs.at(-1), [0.5, 32], `the blur is Quality's while drawing is held at its lock (${blurs.at(-1)})`)
  assert.equal(pacingFeature.lockedFps, 60, 'the mode\'s own lock is still what Settings shows')
  assert.ok(Math.abs(pacingFeature.interval - B60) < 0.05, `and the mode's frame is still what the governor is given as its budget (${pacingFeature.interval} ms)`)
  // The mode changes (a new pacer): the governor starts afresh, and so does the hold.
  pacingFeature.setMode('quality')
  assert.equal(g.lockMs, 0)
  assert.equal(second(), 30, 'Quality\'s own 30')
  assert.equal(pacingFeature.heldFps, 0, 'nothing held under it')
  // Back in Performance with nothing held: Performance's shutter.
  pacingFeature.setMode('performance')
  second()
  assert.deepEqual(blurs.at(-1), [0.25, 20], `Performance's blur again once nothing is held (${blurs.at(-1)})`)
  pacingFeature.destroy()
})
/** Frames at `hz`, as the pacing feature is called by the page: `due` on every refresh. Returns the time after. */
const frames = (hz, seconds, t = 0) => { for (let i = 0; i < hz * seconds; i++) pacingFeature.due((t += 1000 / hz)); return t }
ok('the window moving or the display changing (screen change, pixel ratio, fullscreen, or the poll) measures the refresh again, at once, keeping the lock until it is agreed', () => {
  const run = (trigger) => {
    const d = fakeDisplay()
    pacingFeature.init({ tier: 'desktop', blur: () => {}, storage: null, display: d.env })
    pacingFeature.setMode('quality')
    let t = frames(120, 3)
    assert.equal(pacingFeature.refreshHz, 120)
    trigger?.(d)
    const before = pacingFeature.lockedFps
    t = frames(60, 0.25, t) // 15 refreshes on the other display: not enough to say, the lock is the old one
    assert.equal(pacingFeature.lockedFps, before, 'the old lock while it is measured')
    frames(60, 3, t)
    const out = { hz: pacingFeature.refreshHz, fps: pacingFeature.lockedFps }
    pacingFeature.destroy()
    return out
  }
  // (120 to 60 Hz is a whole multiple: a page behind reads the same, so the timestamps alone do not move it.)
  assert.equal(run(null).hz, 120, 'nothing said: a page 2 refreshes late')
  assert.equal(run((d) => d.screen.dispatchEvent(new Event('change'))).hz, 60, 'the screen\'s change event')
  assert.equal(run((d) => d.doc.dispatchEvent(new Event('fullscreenchange'))).hz, 60, 'entering or leaving fullscreen')
  assert.equal(run((d) => { d.setRatio(2); for (const [, q] of d.queries) q.dispatchEvent(new Event('change')) }).hz, 60, 'a pixel-ratio change (another display)')
  // The poll, about once a second, as the fallback where the browser tells nothing.
  const polled = run((d) => d.setKey('2560x1440@1920,0*2'))
  assert.equal(polled.hz, 60, 'the screen\'s key changed under the poll')
  assert.equal(polled.fps, 30)
})
ok('a lock carried to another display holds Quality\'s rate there, not a frame longer, from the first frame the refresh is agreed (#941)', () => {
  // [the display moved to, Quality's lock there in frames a second]. On 60 Hz the governor holds 33.3 ms (two refreshes).
  for (const [hz, want] of [[144, 36], [165, 33], [120, 30], [240, 30]]) {
    const d = fakeDisplay()
    pacingFeature.init({ tier: 'desktop', blur: () => {}, storage: null, display: d.env, scaleRange: { min: 0.5, max: 1, quality: 0.67 } })
    const g = pacingFeature.governor, B60 = 1000 / 60
    let t = frames(60, 2)
    const feed = (intervalMs) => g.frame({ budgetMs: pacingFeature.interval || pacingFeature.refreshMs, intervalMs, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: pacingFeature.refreshMs, slowestMs: pacingFeature.slowestMs })
    for (let i = 0; i < 400 && !(g.lockMs > 0); i++) { if (i % 3 === 0) g.sample(g.scale, 8 * g.scale * g.scale, 2); feed(2 * B60) }
    t = frames(60, 1, t)
    assert.equal(pacingFeature.heldFps, 30, 'held at 30 on 60 Hz')
    d.screen.dispatchEvent(new Event('change'))
    // The new refresh is agreed within a second; the governor has not been given a frame since, so its lock is still 33.3 ms.
    t = frames(hz, 1, t)
    assert.equal(pacingFeature.refreshHz, hz)
    assert.ok(Math.abs(g.lockMs - 2 * B60) < 0.1, 'the governor\'s lock is still the old display\'s')
    assert.equal(pacingFeature.heldFps, want, `moved to ${hz} Hz: drawing is held at Quality's ${want} there (was ${Math.round(hz / Math.round(2 * B60 * hz / 1000) * 10) / 10} with the lock rounded to refreshes)`)
    // Its next frame fits the lock to the new refresh, and the two agree.
    feed(1000 / want)
    assert.ok(Math.abs(1000 / g.lockMs - want) < 0.2, `the governor fits its lock to ${hz} Hz (${(1000 / g.lockMs).toFixed(1)} fps)`)
    frames(hz, 1, t)
    assert.equal(pacingFeature.heldFps, want)
    pacingFeature.destroy()
  }
})
ok('the display watch listens where the browser has something to listen to, asks again at each new pixel ratio, and lets go on destroy', () => {
  const d = fakeDisplay()
  let moved = 0
  const off = watchDisplay(d.env, () => moved++)
  assert.equal(d.queries.size, 1); assert.ok(d.queries.has('(resolution: 1dppx)'))
  d.setRatio(2)
  d.queries.get('(resolution: 1dppx)').dispatchEvent(new Event('change'))
  assert.equal(moved, 1); assert.ok(d.queries.has('(resolution: 2dppx)'), 'armed again at the new ratio')
  d.screen.dispatchEvent(new Event('change')); d.doc.dispatchEvent(new Event('fullscreenchange'))
  assert.equal(moved, 3)
  off()
  d.screen.dispatchEvent(new Event('change')); d.doc.dispatchEvent(new Event('fullscreenchange')); d.queries.get('(resolution: 2dppx)').dispatchEvent(new Event('change'))
  assert.equal(moved, 3, 'nothing after it is undone')
  // A browser with none of it: nothing to listen to, nothing thrown.
  assert.doesNotThrow(() => watchDisplay({}, () => {})())
  assert.doesNotThrow(() => watchDisplay({ screen: {}, document: { addEventListener() { throw new Error('no') } }, matchMedia: () => { throw new Error('no') } }, () => {})())
})
ok('Custom\'s limit: a typed rate locks at the whole fraction of the refresh at or under it; the preset\'s own lock is kept until it is edited', () => {
  pacingFeature.init({ tier: 'desktop', blur: () => {}, storage: null, display: fakeDisplay().env })
  let t = frames(165, 3)
  pacingFeature.setMode('quality'); assert.equal(pacingFeature.lockedFps, 33)
  pacingFeature.setLimit(30); assert.ok(Math.abs(pacingFeature.lockedFps - 27.5) < 0.2, `a limit is never over: 30 on 165 Hz is ${pacingFeature.lockedFps}`)
  assert.equal(pacingFeature.mode, 'quality')
  pacingFeature.setLimit(45); assert.ok(Math.abs(pacingFeature.lockedFps - 41.3) < 0.2)
  pacingFeature.setLimit(0); assert.equal(pacingFeature.interval, 0, 'every refresh'); assert.equal(pacingFeature.lockedFps, 165)
  pacingFeature.setMode('performance'); assert.equal(pacingFeature.lockedFps, 55, 'the preset\'s own rounding again')
  pacingFeature.setLimit(60); assert.equal(pacingFeature.lockedFps, 55)
  pacingFeature.setLimit(120); assert.equal(pacingFeature.lockedFps, 82.5)
  pacingFeature.destroy()
})

console.log(`feature-registry: ${n} checks passed`)
