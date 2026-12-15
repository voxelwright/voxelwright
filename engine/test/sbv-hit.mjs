// #1762, #1764. Ten consecutive surveyed impacts. Keep the main-thread
// effects clock independent of both GPU pacing and the 150 ms recorder alarm.
import { arg, has, quiet, start } from './kit.mjs'
import { worstEditTime } from '../page/stall-blame.ts'
import { attribute, markScript, sayTrace, startTrace } from './play-trace.mjs'
import { worldStorage } from './play-census.mjs'
import { openStreet } from './sf-brick-fixture.mjs'

const { city, check, failures, finish } = await start()
const giveQuiet = await quiet()
const quality = arg('quality', 'min')
const ceiling = { min: 150, med: 50, high: 50, ultra: 25 }[quality]
const hits = 10

async function measure(mode) {
  const street = await openStreet(city, failures, mode, { quality })
  const { page, ready } = street
  await ready()
  await page.waitForFunction(() => engine.combat && engine.recorder?.summary().durationS > 3, null, { polling: 200, timeout: 90000 })
  const before = await page.evaluate(async () => {
    engine.pose.yaw = Math.PI / 2
    engine.pose.pitch = 0.22
    engine.combat.select('rocket')
    return engine.pick(0, 0)
  })
  const initial = await page.evaluate(worldStorage)
  const path = (mode || 'default') + '/' + quality
  check(street.tiles > 0 && before?.material === 9, path + ' surveyed plaster wall at ' + before?.t + ' cells, ' + street.tiles + ' fine tiles')
  await page.evaluate(markScript)
  const trace = await startTrace(page.context(), page)
  await page.evaluate(async () => {
    const { blameWindow, observeEdits, effectsPending } = await import('/page/stall-blame.ts')
    const e = engine, rec = e.recorder, sample = rec.frame.bind(rec)
    globalThis.effectsPending = effectsPending
    globalThis.audioHits = 0
    if (e.ears) {
      const blast = e.ears.blast.bind(e.ears)
      e.ears.blast = (...args) => { globalThis.audioHits++; return blast(...args) }
    }
    rec.clear()
    const rows = globalThis.hitRows = [], spans = globalThis.hitSpans = []
    const stop = observeEdits((name, start, end) => spans.push({ name, start, ms: end - start }))
    rec.frame = (dt, gap, now, raw) => {
      // A delayed rAF stamp can fall in the middle of synchronous work.
      // Use the real callback to separate effects, the stamps to score gaps.
      const boundary = performance.now()
      sample(dt, gap, now, raw)
      rows.push({ now, boundary, laps: raw.timeline.read(now - gap, now), busy: gap > 50 ? blameWindow(now - gap, now) : [] })
    }
    globalThis.stopHit = () => { rec.frame = sample; stop() }
    await new Promise(resolve => { const off = e.watch(() => { off(); resolve() }) })
  })
  // Start at the exact Phase 0 facade, then spread across the same frontage.
  // Each one actually has to detonate. Never reset the world between hits.
  for (let i = 0; i < hits; i++) {
    await page.evaluate(i => {
      const { eye, forward } = engine.view()
      const dz = [0, 0.28, -0.28, 0.55, -0.55][i % 5]
      engine.combat.fireRocket(eye, [forward[0], forward[1] + (i < 5 ? 0 : -0.32), forward[2] + dz])
    }, i)
    await page.waitForFunction(i => engine.combat.state().rocket.blasts > i, i, { timeout: 15000 })
    await page.waitForTimeout(450)
  }
  // Include settling, delayed effects and the frames that actually present
  // the changes. Do not clip a deferred reply to the gap that first saw it.
  await page.waitForTimeout(4000)
  await page.waitForFunction(() => {
    const w = engine.world
    return !effectsPending() && !engine.settling && !w.stats.stale && !w.paged?.stats.pending
      && w.levels.every(l => !l.dirty && !l.flying)
  }, null, { timeout: 60000 })
  await ready()
  const capture = await page.evaluate(async () => {
    const until = performance.now() + 30000
    for (let i = 0; ; i++) {
      await new Promise(resolve => { const off = engine.watch(() => { off(); resolve() }) })
      const w = engine.world
      if (i && !effectsPending() && !engine.settling && !w.stats.stale && !w.paged?.stats.pending
        && w.levels.every(l => !l.dirty && !l.flying)) break
      if (performance.now() > until) throw new Error('Impact work did not drain at a render boundary')
    }
    stopHit()
    return { rows: hitRows, spans: hitSpans, audio: engine.ears ? audioHits : null, blasts: engine.combat.state().rocket.blasts,
      stalls: engine.recorder.anomalies.filter(a => a.kind === 'frame_stall').map(a => a.detail),
      cost: engine.governor.cost, scale: engine.governor.scale, gpuMs: engine.gpuPassMs,
      faults: engine.gpu.faults, crashed: engine.world.stats.crashed, paged: engine.world.paged?.stats }
  })
  const timing = await trace.stop()
  const memory = await page.evaluate(worldStorage)
  const mib = bytes => (bytes / (1 << 20)).toFixed(2)
  console.log(path, 'GPU pool used / reserved, main Wasm, extra receiver, world worker Wasm (MiB)',
    [memory.usedBytes, memory.capacityBytes, memory.mainWasmBytes, memory.receiverWasmBytes, memory.worldWorkerWasmBytes].map(mib).join(' / '))
  if (capture.paged) {
    const { intents, lastAckIntent, writes, deltas, pending, fault, impacts } = capture.paged
    console.log(path, 'worker peaks (ms) and intent-to-display latency', impacts)
    check(impacts.count === hits && impacts.masks === hits, path + ' worker prepared ' + impacts.count + ' impacts with ' + impacts.masks + ' smoke masks')
    check(memory.worldWorkerWasmBytes > 0 && memory.receiverWasmBytes === 0 && memory.mainWasmBytes >= initial.mainWasmBytes
      && !pending && !fault && intents >= hits && lastAckIntent === intents && writes === intents && deltas > 0,
      path + ' worker committed ' + writes + '/' + intents + ' intents (ack ' + lastAckIntent + ', pending ' + pending + ') and ' + deltas + ' BMD2 deltas with no page arena')
  }
  if (capture.audio !== null) check(capture.audio === hits, path + ' ' + capture.audio + ' audible blast events')
  const after = await page.evaluate(() => engine.pick(0, 0))
  check(capture.blasts === hits && (!after || after.t > before.t + 1), path + ' ten impacts broke the wall, next surface at ' + (after?.t ?? 'sky') + ' cells')
  check(!capture.faults.length && !capture.crashed && !!capture.paged === (mode === 'paged'), path + ' selected renderer with no GPU or worker faults')
  const ticks = capture.rows.map(r => r.now)
  const gaps = ticks.slice(1).map((t, i) => t - ticks[i])
  const max = {}
  for (const { name, ms } of capture.spans) max[name] = Math.max(max[name] ?? 0, ms)
  const effects = capture.spans.filter(s => s.name === 'effects')
  const worst = worstEditTime(capture.spans, capture.rows.map(r => r.boundary))
  const over = gaps.filter(ms => ms > ceiling)
  console.log(path, 'worst main-thread edit spans (ms)', Object.fromEntries(Object.entries(max).map(([name, ms]) => [name, +ms.toFixed(3)])))
  console.log(path, 'effects (ms)', effects.map(s => +s.ms.toFixed(3)).join(', '), 'gaps >50 ms', gaps.filter(ms => ms > 50).length)
  check(effects.length === hits && ['canopy', 'smoke burst', 'smoke refresh', 'rubble'].every(name => capture.spans.filter(s => s.name === name).length === hits)
    && (mode !== 'paged' || ('impact intent' in max && 'worker reply' in max)) && worst <= 50, path + ' ' + effects.length + ' impact effects, worst edit time per frame ' + worst.toFixed(3) + ' ms (limit 50 ms)')
  check(gaps.length > hits && over.length === 0, path + ' ' + gaps.length + ' frame gaps, worst ' + Math.max(...gaps).toFixed(3) + ' ms, ' + over.length + ' over ' + ceiling + ' ms')
  if (over.length || has('trace')) console.log(path, 'end-of-window GPU', { scale: capture.scale, cost: capture.cost, passes: capture.gpuMs })
  const budgetMs = 1000 / 60
  const profile = attribute({ ...timing, ticks, budgetMs, worst: ticks.length })
  check(profile.ok && profile.frames > 1, profile.why ?? profile.frames + ' profiled frame gaps')
  if (profile.ok) {
    const slow = profile.lateFrames.filter(f => f.gapMs > 50)
    if (has('trace') || worst > 50 || over.length) console.log(sayTrace({ ...profile, lateFrames: slow.slice(0, 4) }, { budgetMs }))
    for (const frame of slow.filter(f => f.gapMs > 150 || f.script > 50).slice(0, 4)) {
      const { laps, busy } = capture.rows[frame.frame + 1]
      console.log('stall', { gap: frame.gapMs, script: frame.script, idle: frame.idle, laps, busy, callers: frame.within })
    }
    check(capture.rows.slice(1).every(({ now, laps }, i) =>
      Object.values(laps).reduce((sum, ms) => sum + ms, 0) <= now - ticks[i] + 0.001), 'frame laps fit their own gaps')
    check(capture.rows.some(r => r.laps.draw && r.laps.present && r.laps.overlay), 'draw, present and overlay timed independently')
    check((!slow.some(f => f.gapMs > 150) || capture.stalls.length > 0) &&
      capture.stalls.every(s => Math.abs(s.rawCpuMs + s.outsideFrameMs - s.gapMs) <= 0.11),
      capture.stalls.length + ' recorder reports reconcile with their frame gaps')
  }
  // Inject the separate control inside steer, just AFTER the previous
  // gap was recorded. An unrelated slow gap must not claim the recorder's
  // five-second cooldown before the gap containing the control.
  const { detail, ms, timed, longest } = await page.evaluate(() => new Promise((resolve, reject) => {
    const rec = engine.recorder, sample = rec.frame.bind(rec)
    let start, end, longest = 0
    const timeout = setTimeout(() => { rec.frame = sample; reject(new Error('No frame after control')) }, 10000)
    rec.frame = (dt, gap, now, raw) => {
      sample(dt, gap, now, raw)
      if (end === undefined) {
        rec.clear()
        start = performance.now()
        while (performance.now() - start < 220) { /* controlled main-thread stall */ }
        end = performance.now()
        return
      }
      if (now <= start) { rec.clear(); return }
      longest = Math.max(longest, Math.min(now, end) - Math.max(now - gap, start))
      if (now < end) return
      rec.frame = sample
      clearTimeout(timeout)
      resolve({ ms: end - start, timed: raw.timeline.read(start, end).steer, longest,
        detail: rec.anomalies.find(a => a.kind === 'frame_stall')?.detail })
    }
  }))
  // A refresh stamp can split a synchronous pause. Check all 220 ms in
  // the raw timeline and the corresponding portion in the rounded report.
  check(ms >= 220 && timed >= ms - 0.01 && detail?.longestLap === 'steer'
    && detail.laps.steer >= Math.max(150, longest - 0.1)
    && Math.abs(detail.rawCpuMs + detail.outsideFrameMs - detail.gapMs) <= 0.11,
    'separate 220 ms control attributed to steer (' + timed?.toFixed(2) + ' ms, ' + detail?.laps?.steer + ' ms in the stall)')
  await page.close()
}
try {
  for (const mode of has('live') ? ['live'] : has('paged') ? ['paged'] : has('default') ? [false] : [false, 'paged']) await measure(mode)
} catch (e) {
  failures.push(e.stack)
} finally {
  giveQuiet()
}
await finish('sbv-hit')
