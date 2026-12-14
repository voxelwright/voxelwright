// #1762. Profile a real SF wall impact on the default tree path (or --live).
// Measure every gap independently of the recorder's anomaly notification cooldown.
import { has, start } from './kit.mjs'
import { attribute, markScript, sayTrace, startTrace } from './play-trace.mjs'
import { openStreet } from './sf-brick-fixture.mjs'

const { city, check, failures, finish } = await start()
try {
  const street = await openStreet(city, failures, has('live'))
  const { page, ready } = street
  await ready()
  await page.waitForFunction(() => engine.combat && engine.recorder?.summary().durationS > 3, null, { polling: 200, timeout: 90000 })
  const before = await page.evaluate(async () => {
    engine.pose.yaw = Math.PI / 2
    engine.pose.pitch = 0.22
    engine.combat.select('rocket')
    return engine.pick(0, 0)
  })
  check(street.tiles > 0 && before?.material === 9, `surveyed plaster wall at ${before?.t} cells, ${street.tiles} fine tiles`)
  await page.evaluate(markScript)
  const trace = await startTrace(page.context(), page)
  await page.evaluate(async () => {
    const { blameWindow } = await import('/page/stall-blame.ts')
    const e = engine, rec = e.recorder, sample = rec.frame.bind(rec)
    rec.clear()
    const rows = globalThis.hitRows = []
    rec.frame = (dt, gap, now, raw) => {
      sample(dt, gap, now, raw)
      rows.push({ now, laps: raw.timeline.read(now - gap, now), busy: gap > 50 ? blameWindow(now - gap, now) : [] })
    }
    await new Promise(resolve => { const off = e.watch(() => { off(); resolve() }) })
    const view = e.view()
    e.combat.fireRocket(view.eye, view.forward)
  })
  await page.waitForFunction(() => engine.combat.state().rocket.blasts > 0, null, { timeout: 15000 })
  await ready()
  await page.waitForTimeout(4000)
  const capture = await page.evaluate(() => ({
    rows: hitRows, blasts: engine.combat.state().rocket.blasts,
    stalls: engine.recorder.anomalies.filter(a => a.kind === 'frame_stall').map(a => a.detail),
    faults: engine.gpu.faults, crashed: engine.world.stats.crashed,
  }))
  const timing = await trace.stop()
  const after = await page.evaluate(() => engine.pick(0, 0))
  check(capture.blasts === 1 && (!after || after.t > before.t + 1), `one impact broke the wall, next surface at ${after?.t ?? 'sky'} cells`)
  check(!capture.faults.length && !capture.crashed, 'no GPU or worker faults')
  const ticks = capture.rows.map(r => r.now)
  const budgetMs = 1000 / 60
  const profile = attribute({ ...timing, ticks, budgetMs, worst: ticks.length })
  check(profile.ok && profile.frames > 1, profile.why ?? `${profile.frames} profiled frame gaps`)
  if (profile.ok) {
    const slow = profile.lateFrames.filter(f => f.gapMs > 50)
    console.log(sayTrace({ ...profile, lateFrames: slow.slice(0, 4) }, { budgetMs }))
    for (const frame of slow.filter(f => f.gapMs > 150 || f.script > 50)) {
      const { laps, busy } = capture.rows[frame.frame + 1]
      console.log('stall', { gap: frame.gapMs, script: frame.script, idle: frame.idle, laps, busy, callers: frame.within })
    }
    check(capture.rows.slice(1).every(({ now, laps }, i) =>
      Object.values(laps).reduce((sum, ms) => sum + ms, 0) <= now - ticks[i] + 0.001), 'frame laps fit their own gaps')
    check(capture.rows.some(r => r.laps.draw && r.laps.present && r.laps.overlay), 'draw, present and overlay timed independently')
    check((!slow.some(f => f.gapMs > 150) || capture.stalls.length > 0) &&
      capture.stalls.every(s => Math.abs(s.rawCpuMs + s.outsideFrameMs - s.gapMs) <= 0.11),
      `${capture.stalls.length} recorder reports reconcile with their frame gaps`)
  }
  // The impact may have no >150 ms stall. Outside the measured window, force one inside
  // the steer lap and require the recorder itself to find it, even on a fast host.
  await page.evaluate(() => {
    engine.recorder.clear()
    const off = engine.watch(() => {
      off()
      const until = performance.now() + 220
      while (performance.now() < until) { /* controlled main-thread stall */ }
    })
  })
  await page.waitForFunction(() => engine.recorder.anomalies.some(a => a.kind === 'frame_stall'), null, { timeout: 10000 })
  const detail = await page.evaluate(() => engine.recorder.anomalies.find(a => a.kind === 'frame_stall').detail)
  check(detail.longestLap === 'steer' && detail.laps.steer >= 150 && Math.abs(detail.rawCpuMs + detail.outsideFrameMs - detail.gapMs) <= 0.11,
    `separate 220 ms control attributed to steer (${detail.laps?.steer} ms)`)
} catch (e) {
  failures.push(e.stack)
}
await finish('sbv-hit')
