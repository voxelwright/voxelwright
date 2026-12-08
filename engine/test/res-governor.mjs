// The dynamic resolution governor (page/res-governor.ts, #704, #941) on synthetic frame-time traces.
// A simulated GPU costs `fixed + K(t) * scale^2` ms a frame; the clock's readings arrive two frames late on every third
// frame, tagged with the scale their frame was drawn at, as main.ts's clock gives them. Each case also runs with the
// mechanism it covers turned off and asserts that run fails, so the case holds that mechanism and not luck.
import assert from 'node:assert/strict'
import { createGovernor, GOVERNOR_DEFAULTS, QUALITY_STEPS } from '../page/res-governor.ts'

const RANGE = { min: 0.5, max: 1, quality: 0.67 }
const B60 = 1000 / 60, B30 = 1000 / 30

/** A deterministic jitter in [-1, 1]. */
const noise = (i) => { const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) * 2 - 1 }

/**
 * Runs `frames` frames. `load(i)` gives K (ms at scale 1, before the fixed passes) and optionally `fixed`, `cpu`
 * (main-thread work, ms) and `jitter` (share of noise on each reading). Returns the scale trace and what changed.
 */
function run({ frames, load, budget = B60, role = 'drive', config = {}, clocked = true, start, lockMs = 0 }) {
  const g = createGovernor(RANGE, config)
  g.setRole(role)
  if (start !== undefined) { g.pin(start); g.unpin() }
  const scales = [], sheds = [], costs = [], drawnAt = []
  let ups = 0, downs = 0, changes = 0, shedMoves = 0
  for (let i = 0; i < frames; i++) {
    const l = load(i)
    const fixed = l.fixed ?? 4
    const s = g.scale
    const cost = fixed + l.k * s * s * (1 - 0.04 * g.shed)
    drawnAt.push(s)
    costs.push(cost)
    // A reading of the frame drawn two frames ago, on every third frame.
    if (clocked && i >= 2 && i % 3 === 0) {
      const at = drawnAt[i - 2], j = 1 + (l.jitter ?? 0) * noise(i)
      g.sample(at, l.k * at * at * j * (1 - 0.06 * Math.min(sheds[i - 2] ?? 0, 3)), fixed * j)
    }
    // The interval: the vsync the frame made (a lock waits for its own), or late if the CPU or the GPU took longer.
    const work = Math.max(cost, l.cpu ?? 3)
    const vsync = 1000 / 60
    const interval = Math.max(lockMs, Math.ceil(work / vsync - 1e-9) * vsync)
    const prevScale = g.scale, prevShed = g.shed
    if (g.frame({ budgetMs: budget, intervalMs: interval, workCpuMs: l.cpu ?? 3 })) changes++
    if (g.scale > prevScale + 1e-9) ups++
    if (g.scale < prevScale - 1e-9) downs++
    if (g.shed !== prevShed) shedMoves++
    scales.push(g.scale)
    sheds.push(g.shed)
  }
  return { g, scales, sheds, costs, ups, downs, changes, shedMoves }
}

const firstBelow = (scales, from, v) => { for (let i = from; i < scales.length; i++) if (scales[i] <= v + 1e-9) return i - from; return Infinity }
const changesIn = (scales, a, b) => { let n = 0; for (let i = a + 1; i < b; i++) if (Math.abs(scales[i] - scales[i - 1]) > 1e-9) n++; return n }

// ── 1. A step load: the scale drops within a few frames, then holds. Covers the panic drop. ─────────────────────
{
  // K 8 ms settles near full scale; at frame 600 the view gets 2.5x dearer (a tunnel mouth, the neon district).
  const load = (i) => ({ k: i < 600 ? 8 : 20 })
  const a = run({ frames: 1500, load })
  const settled = Math.sqrt((B60 * GOVERNOR_DEFAULTS.aimShare - 4) / 20)
  const reaction = firstBelow(a.scales, 600, settled + 0.05)
  assert.ok(reaction <= 12, `step: reached ${settled.toFixed(2)} in ${reaction} frames (want <= 12)`)
  assert.ok(changesIn(a.scales, 700, 1500) <= 2, `step: ${changesIn(a.scales, 700, 1500)} changes after settling`)
  const over = a.costs.slice(700).filter((c) => c > B60).length
  assert.equal(over, 0, `step: ${over} frames over budget after settling`)
  // Control: without the panic drop (smoothed readings only) it takes far longer.
  const noPanic = run({ frames: 1500, load, config: { panicConfirm: 1e9 } })
  assert.ok(firstBelow(noPanic.scales, 600, settled + 0.05) > 12, 'step control: without the panic drop the reaction should be slow')
  console.log(`res-governor step: ${a.scales[599].toFixed(3)} -> ${a.scales[1499].toFixed(3)} in ${reaction} frames (no panic: ${firstBelow(noPanic.scales, 600, settled + 0.05)})`)
}

// ── 2. A spike: one dear reading does not move the scale. Covers outlier rejection. ───────────────────────────
{
  const load = (i) => ({ k: i === 600 || i === 601 || i === 602 ? 30 : 10 })
  const a = run({ frames: 1200, load })
  assert.equal(changesIn(a.scales, 500, 1200), 0, `spike: ${changesIn(a.scales, 500, 1200)} changes around a one-reading spike`)
  const chase = run({ frames: 1200, load, config: { outlierRatio: Infinity, panicConfirm: 1 } })
  assert.ok(changesIn(chase.scales, 500, 1200) > 0, 'spike control: a governor that believes every reading should chase the spike')
  // Two dear readings in a row are not an outlier: they drop the scale (the step case's panic).
  const twice = run({ frames: 1200, load: (i) => ({ k: i >= 600 && i < 606 ? 30 : 10 }) })
  assert.ok(twice.downs > 0, 'spike: two over-budget readings in a row should drop the scale')
  console.log(`res-governor spike: held at ${a.scales[700].toFixed(3)} (believing every reading: ${chase.downs} drops)`)
}

// ── 3. A slow ramp with noisy readings: the scale only falls, in few steps. Covers smoothing and the deadband. ──
{
  const load = (i) => ({ k: 8 + 12 * Math.min(1, i / 2400), jitter: 0.12 })
  const a = run({ frames: 2700, load, start: 1 })
  assert.equal(a.ups, 0, `ramp: ${a.ups} raises while the load only grew`)
  assert.ok(a.downs <= 20, `ramp: ${a.downs} drops`)
  const over = a.costs.filter((c) => c > B60).length
  assert.ok(over <= 3, `ramp: ${over} frames over budget`)
  const raw = run({ frames: 2700, load, start: 1, config: { history: 1, deadband: 0, raiseDwell: 0, minChangeFrames: 0, outlierRatio: Infinity } })
  assert.ok(raw.ups > 5, `ramp control: unsmoothed it should wobble (${raw.ups} raises)`)
  console.log(`res-governor ramp: ${a.downs} drops, ${a.ups} raises, ${over} late frames (unsmoothed: ${raw.ups} raises)`)
}

// ── 4. Oscillation bait: a load that flips every 20 frames. Covers the raise dwell and the change period. ─────
{
  const load = (i) => ({ k: Math.floor(i / 20) % 2 ? 18 : 9 })
  const a = run({ frames: 2400, load })
  const n = changesIn(a.scales, 300, 2400)
  assert.ok(n <= 2, `bait: ${n} changes in 2100 frames of a flipping load`)
  const over = a.costs.slice(300).filter((c) => c > B60).length
  assert.equal(over, 0, `bait: ${over} frames over budget once settled`)
  const eager = run({ frames: 2400, load, config: { raiseDwell: 0, deadband: 0, minChangeFrames: 0 } })
  assert.ok(changesIn(eager.scales, 300, 2400) > 20, `bait control: without hysteresis it should follow the bait (${changesIn(eager.scales, 300, 2400)} changes)`)
  console.log(`res-governor bait: ${n} changes, held at ${a.scales[2399].toFixed(3)} (no hysteresis: ${changesIn(eager.scales, 300, 2400)} changes)`)
}

// ── 5. Quality steps: shed in order at the minimum, given back in reverse once they fit, without flapping. ─────
{
  // Over at the minimum from 300 to 1500 (K 40 with 6 ms fixed), then cheap again.
  const load = (i) => ({ k: i >= 300 && i < 1500 ? 40 : 8, fixed: i >= 300 && i < 1500 ? 6 : 4 })
  const a = run({ frames: 3600, load })
  const order = []
  for (let i = 1; i < a.sheds.length; i++) if (a.sheds[i] !== a.sheds[i - 1]) order.push(a.sheds[i])
  const all = QUALITY_STEPS.length
  const up = Array.from({ length: all }, (_, i) => i + 1)
  assert.deepEqual(order, [...up, ...up.slice(0, -1).reverse(), 0], `steps: shed then restored as ${order.join(',')}`)
  assert.equal(all, 7)
  const firstShed = a.sheds.findIndex((s) => s > 0)
  assert.ok(a.scales[firstShed] <= RANGE.min + 1e-9, 'steps: shed only at the minimum scale')
  const quick = run({ frames: 3600, load: (i) => ({ k: Math.floor(i / 150) % 2 ? 40 : 8, fixed: Math.floor(i / 150) % 2 ? 6 : 4 }), config: { restoreDwell: 0, shedDwell: 1 } })
  const slow = run({ frames: 3600, load: (i) => ({ k: Math.floor(i / 150) % 2 ? 40 : 8, fixed: Math.floor(i / 150) % 2 ? 6 : 4 }) })
  assert.ok(slow.shedMoves < quick.shedMoves / 2, `steps: dwells should damp a flipping load (${slow.shedMoves} vs ${quick.shedMoves} moves)`)
  console.log(`res-governor steps: ${order.join(' ')} (flipping load: ${slow.shedMoves} step moves, no dwell: ${quick.shedMoves})`)
}

// ── 6. Quality mode: a safety net that never lowers the scale while the 30 lock holds. ────────────────────────
{
  // Dear but inside 33 ms, with noisy readings: the lock holds, so nothing moves.
  const held = run({ frames: 1800, role: 'guard', budget: B30, lockMs: B30, load: () => ({ k: 40, fixed: 6, jitter: 0.3 }) })
  assert.equal(held.downs + held.ups, 0, 'guard: the scale moved while the lock held')
  assert.equal(held.scales[0], 0.67, 'guard: rests at the quality ceiling')
  // The lock is missed by the GPU: it lowers.
  const missed = run({ frames: 1800, role: 'guard', budget: B30, lockMs: B30, load: (i) => ({ k: i < 300 ? 40 : 90, fixed: 8 }) })
  assert.ok(missed.downs > 0, 'guard: should lower the scale when the GPU misses the lock')
  // Missed by the CPU: fewer pixels would not help, so it does not lower.
  const cpu = run({ frames: 1800, role: 'guard', budget: B30, lockMs: B30, load: () => ({ k: 20, fixed: 4, cpu: 40 }) })
  assert.equal(cpu.downs, 0, 'guard: lowered the scale for a CPU-bound miss')
  // Quality steps are Performance's: the guard sheds none.
  assert.equal(Math.max(...missed.sheds), 0)
  console.log(`res-governor guard: held ${held.scales[1799]}, GPU miss -> ${missed.scales[1799].toFixed(3)}, CPU miss -> ${cpu.scales[1799]}`)
}

// ── 6b. Quality mode at the Broadway Tunnel's east portal: a step in GPU cost that 0.65 misses and 0.5 fits. ──────
{
  // Lane 2Q measured it: 27 to 34 of every 40 frames missed the 30 lock at 0.65 (the tier's rest), for about 200 frames, until the guard
  // had crept to 0.5 at 0.05 a step. The cost scales with the pixels; 6 ms of fixed passes, K 40 then 80: at the 0.67 rest that
  // is 24 then 42 ms, at 0.5 it is 26 ms. The guard must reach a scale that fits in a few frames, hold it, and climb
  // back slowly after the portal.
  const portal = (at) => (i) => ({ k: i >= at && i < at + 600 ? 80 : 40, fixed: 6 })
  for (const at of [300, 301, 302]) {
    const a = run({ frames: 1500, role: 'guard', budget: B30, lockMs: B30, load: portal(at) })
    const fitScale = Math.sqrt((B30 * GOVERNOR_DEFAULTS.aimShare - 6) / 80)
    const reached = firstBelow(a.scales, at, fitScale + 1e-9)
    assert.ok(reached <= 10, `portal(${at}): reached the scale that fits (${fitScale.toFixed(3)}) in ${reached} frames (want <= 10)`)
    const missed = a.costs.slice(at, at + 40).filter((c) => c > B30).length
    assert.ok(missed <= 10, `portal(${at}): ${missed} of the first 40 frames missed the lock`)
    assert.equal(a.costs.slice(at + 40, at + 600).filter((c) => c > B30).length, 0, `portal(${at}): misses after settling`)
    assert.equal(changesIn(a.scales, at + 15, at + 600), 0, `portal(${at}): the scale moved inside the portal after settling`)
    assert.ok(a.scales[at + 599] >= RANGE.min, 'portal: stays in range')
    // After the portal: the raise is slow (0.05 a step after 240 calm frames), never past the rest.
    let back = Infinity
    for (let i = at + 600; i < a.scales.length; i++) if (a.scales[i] >= RANGE.quality - 0.03) { back = i - (at + 600); break }
    assert.ok(back >= 240, `portal(${at}): climbed back after ${back} frames (want a slow raise, >= 240)`)
    assert.ok(Math.max(...a.scales) <= RANGE.quality + 1e-9, `portal(${at}): rose over the rest`)
  }
  const a = run({ frames: 1500, role: 'guard', budget: B30, lockMs: B30, load: portal(300) })
  // Control: the old creep (0.05 a step, a 90-frame hold) takes seconds, as in the measured race.
  const creep = run({ frames: 1500, role: 'guard', budget: B30, lockMs: B30, load: portal(300), config: { guardJump: false } })
  const slowFrames = firstBelow(creep.scales, 300, 0.55)
  assert.ok(slowFrames > 60, `portal control: the creep reached the fit in ${slowFrames} frames, should be slow`)
  // A reading's noise alone does not lower the scale while the lock holds.
  const calm = run({ frames: 1800, role: 'guard', budget: B30, lockMs: B30, load: () => ({ k: 40, fixed: 6, jitter: 0.5 }) })
  assert.equal(calm.downs, 0, 'portal: noisy readings lowered the scale while the lock held')
  // A CPU-bound step does not jump either.
  const cpu = run({ frames: 900, role: 'guard', budget: B30, lockMs: B30, load: (i) => ({ k: 40, fixed: 6, cpu: i >= 300 ? 45 : 3 }) })
  assert.equal(cpu.downs, 0, 'portal: lowered the scale for a CPU-bound step')
  console.log(`res-governor portal: ${RANGE.quality} -> ${a.scales[320].toFixed(3)} in ${firstBelow(a.scales, 300, 0.55)} frames, ${a.costs.slice(300, 340).filter((c) => c > B30).length} of 40 missed (creep: ${slowFrames} frames); back at the rest after the portal`)
}

// ── 7. Without a clock (Safari, phones): late intervals steer, the CPU guard holds, drops back off. ───────────
{
  const gpuBound = run({ frames: 1200, clocked: false, load: () => ({ k: 22 }) })
  assert.ok(gpuBound.downs > 0 && gpuBound.scales[1199] < 1, 'unclocked: late GPU-bound frames should lower the scale')
  const cpuBound = run({ frames: 1200, clocked: false, load: () => ({ k: 4, cpu: 20 }) })
  assert.equal(cpuBound.downs, 0, 'unclocked: CPU-bound late frames must not lower the scale (#155)')
  // Escalating holds: a load just over the line does not saw up and down every second.
  const edge = run({ frames: 3600, clocked: false, load: () => ({ k: 15.5 }) })
  assert.ok(edge.changes <= 12, `unclocked: ${edge.changes} changes on a load at the edge in a minute`)
  const noHold = run({ frames: 3600, clocked: false, load: () => ({ k: 15.5 }), config: { dropHolds: [0], probeDwell: 1 } })
  assert.ok(noHold.changes > edge.changes * 2, `unclocked control: without holds it should saw (${noHold.changes} vs ${edge.changes})`)
  console.log(`res-governor unclocked: GPU-bound -> ${gpuBound.scales[1199].toFixed(3)}, CPU-bound held, edge ${edge.changes} changes (no holds: ${noHold.changes})`)
}

// ── 8. Pinned and resting. ─────────────────────────────────────────────────────────────────────────────────────
{
  const g = createGovernor(RANGE)
  g.pin(0.8)
  for (let i = 0; i < 300; i++) { if (i % 3 === 0) g.sample(0.8, 40, 6); assert.equal(g.frame({ budgetMs: B60, intervalMs: 50, workCpuMs: 2 }), false) }
  assert.equal(g.scale, 0.8)
  assert.equal(g.role, 'off')
  g.unpin()
  assert.equal(g.role, 'drive')
  // Resting at 30 a second on purpose: the long intervals say nothing (no clock: nothing moves).
  const r = createGovernor(RANGE)
  for (let i = 0; i < 1200; i++) r.frame({ budgetMs: B60, intervalMs: B30, workCpuMs: 2, calm: true })
  assert.equal(r.scale, 0.67, 'opens at the Quality scale; resting without a clock moves nothing')
  // Quality to Performance and back: the guard rests at its ceiling again.
  r.setRole('guard'); assert.equal(r.scale, 0.67); r.setRole('drive'); r.setRole('guard'); assert.equal(r.scale, 0.67)
  console.log('res-governor pinned and resting: held')
}

// ── 9. Performance's floor below the tier's minimum with TSR (#704). ─────────────────────────────────────────────
// A load no scale fits: Performance drives to `driveMin` (0.35) before it sheds; Quality's guard and a range without
// `driveMin` (Spatial or Off) stop at `min` (0.5). Holds the floor: on the old governor `driveMin` is ignored and it stops at 0.5.
{
  const TSR = { ...RANGE, driveMin: 0.35 }
  const heavy = () => ({ sample: (g, at) => g.sample(at, 120 * at * at, 6) })
  const settle = (g, budget, frames = 900) => { for (let i = 0; i < frames; i++) { if (i % 3 === 0) heavy().sample(g, g.scale); g.frame({ budgetMs: budget, intervalMs: budget * 2, workCpuMs: 2 }) } }
  const drive = createGovernor(TSR)
  settle(drive, B60)
  assert.equal(drive.scale, 0.35, `Performance with TSR drives to its floor (got ${drive.scale})`)
  assert.equal(drive.floor, 0.35, `Governor.floor exposes driveMin in drive role (got ${drive.floor})`)
  assert.ok(drive.lateShare > 0.5, `Governor.lateShare tracks late intervals in clocked drive role (got ${drive.lateShare})`)
  assert.equal(drive.range.driveMin, 0.35)
  const plain = createGovernor(RANGE)
  settle(plain, B60)
  assert.equal(plain.scale, 0.5, `without driveMin Performance stops at min (got ${plain.scale})`)
  assert.equal(plain.floor, 0.5)
  const guard = createGovernor(TSR)
  guard.setRole('guard')
  assert.equal(guard.floor, 0.5, `Governor.floor keeps min in guard role (got ${guard.floor})`)
  settle(guard, B30)
  assert.ok(guard.scale >= 0.5 - 1e-9, `Quality keeps min as its floor (got ${guard.scale})`)
  // The upscaler switched to Spatial: the range loses driveMin and the scale comes back up to min at once.
  drive.setRange({ ...RANGE, driveMin: 0.5 })
  assert.equal(drive.scale, 0.5, `leaving TSR lifts the scale to min (got ${drive.scale})`)
  assert.equal(drive.floor, 0.5)
  console.log('res-governor TSR floor: held (Performance 0.35, Quality and Spatial 0.5)')
}

// ── 10. Budget inflation guard, RefreshMeter boot stall immunity, and phone ultra floor/VRAM caps (#903) ──────
{
  const prevLoc = globalThis.location
  if (!prevLoc) globalThis.location = new URL('http://127.0.0.1/sf/index.html')
  try {
    const { governorBudgetMs } = await import('../page/main/frame-loop.ts')
    const { createRefreshMeter, qualitySpecFor, QUALITY_SPECS } = await import('../page/perf-mode.ts')
    const { scaleRangeFor } = await import('../page/main/boot.ts')
    const { setBudgetTier } = await import('../page/bay.ts')

    // 10a. Budget must NOT inflate to 80 ms when GPU-bound frames push screenMs to 80+ ms.
    const bootPerfBudget = governorBudgetMs({ interval: 16.67, refreshMs: 16.67, refreshKnown: false, rate: 60, mode: 'performance' })
    assert.ok(bootPerfBudget <= 16.68, `bootstrapping performance budget stays <= 16.68 ms (got ${bootPerfBudget})`)
    const maxBootBudget = governorBudgetMs({ interval: 0, refreshMs: 85, refreshKnown: false, rate: 0, mode: 'performance' })
    assert.ok(maxBootBudget <= 16.68, `inflated refreshMs while bootstrapping clamps to <= 16.68 ms (got ${maxBootBudget})`)
    const settledMaxBudget = governorBudgetMs({ interval: 0, refreshMs: 85, refreshKnown: true, rate: 0, mode: 'performance' })
    assert.ok(settledMaxBudget <= 33.35, `settled performance budget never inflates past 33.35 ms (got ${settledMaxBudget})`)
    const qualityBudget = governorBudgetMs({ interval: 33.33, refreshMs: 16.67, refreshKnown: true, rate: 30, mode: 'quality' })
    assert.ok(Math.abs(qualityBudget - 33.33) < 0.05, `quality 30 fps lock keeps 33.33 ms budget (got ${qualityBudget})`)

    // Under 80 ms GPU frames, using governorBudgetMs drops scale to 0.50 (whereas an inflated 85 ms budget holds 0.67).
    const healthy = createGovernor({ min: 0.5, max: 1, quality: 0.67 })
    for (let i = 0; i < 60; i++) {
      if (i % 3 === 0) healthy.sample(healthy.scale, 74 * healthy.scale * healthy.scale, 6)
      healthy.frame({ budgetMs: bootPerfBudget, intervalMs: 80, workCpuMs: 4 })
    }
    assert.equal(healthy.scale, 0.5, `80 ms GPU frames with un-inflated budget drop scale to 0.50 (got ${healthy.scale})`)
    const inflated = createGovernor({ min: 0.5, max: 1, quality: 0.67 })
    for (let i = 0; i < 60; i++) {
      if (i % 3 === 0) inflated.sample(inflated.scale, 74 * inflated.scale * inflated.scale, 6)
      inflated.frame({ budgetMs: 85, intervalMs: 80, workCpuMs: 4 })
    }
    assert.ok(inflated.scale > 0.6, `control: inflated 85 ms budget falsely holds scale up (${inflated.scale})`)

    // 10b. createRefreshMeter must NEVER latch 80 ms (12 Hz) or 33.3 ms (30 Hz) GPU-bound boot frames.
    const meter = createRefreshMeter()
    let t = 0
    for (let i = 0; i < 64; i++) { t += 80; meter.sample(t) }
    assert.equal(meter.known, false, '80 ms boot gaps must not latch RefreshMeter as known')
    assert.ok(Math.abs(meter.periodMs - 1000 / 60) < 0.05, `80 ms boot gaps leave default 60 Hz period (got ${meter.periodMs})`)
    for (let i = 0; i < 64; i++) { t += 33.33; meter.sample(t) }
    assert.equal(meter.known, false, '33.3 ms GPU-bound boot gaps must not latch RefreshMeter as 30 Hz')
    for (let i = 0; i < 48; i++) { t += 1000 / 120; meter.sample(t) }
    assert.equal(meter.known, true, 'real 120 Hz frames latch RefreshMeter')
    assert.ok(Math.abs(meter.periodMs - 1000 / 120) < 0.1, `measured 120 Hz period (got ${meter.periodMs})`)

    // Also verify downward refinement from 60 Hz to 120 Hz when faster frames arrive.
    const refineMeter = createRefreshMeter()
    let t2 = 0
    for (let i = 0; i < 20; i++) { t2 += 1000 / 60; refineMeter.sample(t2) }
    assert.ok(Math.abs(refineMeter.periodMs - 1000 / 60) < 0.1)
    for (let i = 0; i < 80; i++) { t2 += 1000 / 120; refineMeter.sample(t2) }
    assert.ok(Math.abs(refineMeter.periodMs - 1000 / 120) < 0.1, `refined downward to 120 Hz (got ${refineMeter.periodMs})`)

    // 10c. Phone ultra scale range allows 0.50 floor and caps VRAM-heavy pass specs.
    setBudgetTier('phone')
    const phoneUltraRange = scaleRangeFor('tsr', 'ultra', false, true)
    assert.equal(phoneUltraRange.min, 0.5, `phone ultra min scale allows 0.50 (got ${phoneUltraRange.min})`)
    assert.equal(phoneUltraRange.driveMin, 0.5, `phone ultra driveMin allows 0.50 (got ${phoneUltraRange.driveMin})`)
    setBudgetTier('ultra')
    const deskUltraRange = scaleRangeFor('tsr', 'ultra', false, false)
    assert.equal(deskUltraRange.min, 0.67, `desktop ultra keeps 0.67 min scale (got ${deskUltraRange.min})`)
    setBudgetTier('desktop')

    const phoneSpec = qualitySpecFor('ultra', true)
    assert.ok(phoneSpec.dynShadowSize <= 1024, `phone ultra dynShadowSize <= 1024 (got ${phoneSpec.dynShadowSize})`)
    assert.ok(phoneSpec.sunSide <= 512, `phone ultra sunSide <= 512 (got ${phoneSpec.sunSide})`)
    assert.ok(phoneSpec.envProbeSize <= 64, `phone ultra envProbeSize <= 64 (got ${phoneSpec.envProbeSize})`)
    assert.equal(phoneSpec.taaMeta, false, 'phone ultra disables taaMeta')
    assert.ok(phoneSpec.froxelDims[0] <= 120, `phone ultra froxelDims capped (got ${phoneSpec.froxelDims.join('x')})`)
    assert.equal(qualitySpecFor('ultra', false), QUALITY_SPECS.ultra, 'desktop ultra spec stays unchanged')
    console.log('res-governor #903 guards: PASS (budget, refresh meter, phone ultra floor & VRAM caps)')
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
}

// ── 11. A clock that is not the frame's GPU time, and a rate no setting holds (#941). ─────────────────────────────
// The whole loop, as the page runs it: a display that offers a refresh every `1000 / hz` ms, the page's own pacer and
// refresh meter (perf-mode.ts), the budget frame-loop.ts hands the governor, and a GPU that takes `cost(scale, shed)` ms a
// frame while its clock says `clock(scale, shed)`. A frame is offered at the first refresh after the GPU is done with
// the one before last (Chrome holds requestAnimationFrame back behind the GPU with one frame in flight), so intervals
// are whole refreshes and, drawing every refresh, their mean is what a frame takes.
{
  const prevLoc = globalThis.location
  if (!prevLoc) globalThis.location = new URL('http://127.0.0.1/sf/index.html')
  try {
    const { governorBudgetMs } = await import('../page/main/frame-loop.ts')
    const { createFramePacer, createRefreshMeter, LOCK_ROUNDING, rateHoldNotice } = await import('../page/perf-mode.ts')
    const DESK = { min: 0.5, driveMin: 0.35, max: 1, quality: 0.67 }

    /**
     * Plays `seconds`. `gpu(t)` gives `{ cost(s, shed), clock(s, shed) -> [scaledMs, fixedMs] }`; `cpu(t)` the main thread's
     * work, ms. The first 1.5 s are the page arriving (cheap frames, `busy`), as a page's loading is: the meter learns the display there.
     */
    function play({ hz, seconds, gpu, cpu = () => 3, range = DESK, config = {}, jitter = 0.05 }) {
      const period = 1000 / hz
      const meter = createRefreshMeter()
      const pacer = createFramePacer(60, LOCK_ROUNDING.performance, meter, 30)
      const g = createGovernor(range, config)
      const frames = []
      const drawn = []
      // The GPU draws one frame at a time; the browser offers the next refresh while at most one frame waits behind it.
      let free = 0, freeBefore = 0, last = -Infinity, n = 0, lastWork = 0, workSmooth = cpu(0)
      for (let i = 0; i * period < seconds * 1000; i++) {
        const t = i * period
        // (And the main thread must be done with the last frame's own work.)
        if (t < freeBefore - 1e-6 || t < last + lastWork - 1e-6) continue
        pacer.hold?.(g.holdMs ?? 0)
        if (!pacer.due(t)) continue
        const arriving = t < 1500
        const now = gpu(t), s = g.scale, shed = g.shed
        const work = cpu(t)
        // The frame is on the GPU after the main thread's work, and done `cost` later.
        const cost = arriving ? 2 : now.cost(s, shed) * (1 + jitter * noise(n))
        freeBefore = free
        free = Math.max(t + work, free) + cost
        drawn.push({ s, shed, now })
        if (n >= 2 && n % 3 === 0 && !arriving) {
          const was = drawn[n - 2], [scaledMs, fixedMs] = was.now.clock(was.s, was.shed), j = 1 + jitter * noise(n + 7)
          g.sample(was.s, scaledMs * j, fixedMs * j)
        }
        const budget = governorBudgetMs({ interval: pacer.interval, refreshMs: pacer.period, refreshKnown: meter.known, rate: 60, mode: 'performance', held: pacer.held })
        const interval = last === -Infinity ? budget : t - last
        // (The thread's work as the page gives it: smoothed over about twenty frames, frame-loop.ts `workCpuMs`.)
        workSmooth += (work - workSmooth) * 0.05
        g.frame({ budgetMs: budget, intervalMs: interval, workCpuMs: workSmooth, refreshMs: pacer.period, heldMs: lastWork, busy: arriving })
        frames.push({ t, interval, budget, scale: g.scale, shed: g.shed, hold: g.holdMs ?? 0 })
        last = t; lastWork = work; n++
      }
      return { g, frames, period }
    }
    /** When the rate, the scale and the steps last changed (ms), and how often each changed after `from` ms. */
    const moves = (frames, key, from = 0) => { let count = 0, at = 0; for (let i = 1; i < frames.length; i++) if (Math.abs(frames[i][key] - frames[i - 1][key]) > 1e-9 && frames[i].t >= from) { count++; at = frames[i].t } return { count, at } }
    /** Share of the frames after `from` ms that were on screen for the frame the governor aims at, within half a refresh. */
    const evenShare = ({ frames, period }, from) => { const xs = frames.filter((f) => f.t >= from); return xs.filter((f) => Math.abs(f.interval - f.budget) <= period * 0.5 + 1e-6).length / Math.max(1, xs.length) }
    const fpsOf = (hold) => (hold > 0 ? Math.round(1000 / hold) : 60)
    /** How often `key` turned round (rose after falling, or fell after rising) after `from` ms. */
    const turns = (frames, key, from = 0) => { let n = 0, dir = 0; for (let i = 1; i < frames.length; i++) { const d = Math.sign(Math.round((frames[i][key] - frames[i - 1][key]) * 1e6)); if (!d || frames[i].t < from) continue; if (dir && d !== dir) n++; dir = d } return n }

    // 11a. The MacBook Pro (M1 Pro) at Medium, measured 2026-12-08: a frame takes 17 + 25 s^2 ms, the clock says
    // 2.6 + 9.4 s^2. No scale reaches 60. Medium has little to shed: a step saves 1% of the frame.
    const m1 = () => ({ cost: (s, shed) => (17 + 25 * s * s) * (1 - 0.01 * shed), clock: (s, shed) => [9.4 * s * s * (1 - 0.02 * shed), 2.6] })
    for (const [hz, wantFps] of [[120, 40], [60, 30]]) {
      const a = play({ hz, seconds: 300, gpu: m1 })
      const rate = moves(a.frames, 'hold'), scaleMoves = moves(a.frames, 'scale'), stepMoves = moves(a.frames, 'shed')
      const settled = Math.max(rate.at, 1500)
      const end = a.frames.at(-1)
      assert.ok(end.hold > 0, `M1 Pro ${hz} Hz: the governor holds a lower rate (holdMs ${end.hold})`)
      assert.equal(fpsOf(end.hold), wantFps, `M1 Pro ${hz} Hz: held at ${fpsOf(end.hold)} fps, want ${wantFps}`)
      assert.ok(settled <= 15_000, `M1 Pro ${hz} Hz: the rate settled after ${(settled / 1000).toFixed(1)} s (want <= 15)`)
      const even = evenShare(a, settled + 1000)
      assert.ok(even >= 0.99, `M1 Pro ${hz} Hz: ${(even * 100).toFixed(1)}% of frames even after settling (want >= 99)`)
      assert.ok(rate.count <= 2, `M1 Pro ${hz} Hz: the rate changed ${rate.count} times in five minutes`)
      assert.equal(a.frames.filter((f, i) => i > 0 && f.hold < a.frames[i - 1].hold).length, 0, `M1 Pro ${hz} Hz: the rate came back up on a load that never eased`)
      // Giving back is slow and one way: after the rate settles the scale and the steps may each turn round twice at most,
      // and the last two minutes are still.
      const turned = turns(a.frames, 'scale', settled) + turns(a.frames, 'shed', settled)
      assert.ok(turned <= 2, `M1 Pro ${hz} Hz: the scale and the steps turned round ${turned} times after the rate settled (flapping)`)
      const lateMoves = moves(a.frames, 'scale', 180_000).count + moves(a.frames, 'shed', 180_000).count
      assert.ok(lateMoves <= 1, `M1 Pro ${hz} Hz: ${lateMoves} changes of scale or steps in the last two minutes`)
      assert.ok(a.g.clockGain > 2, `M1 Pro ${hz} Hz: learned that the clock under-reads (gain ${a.g.clockGain.toFixed(2)})`)
      assert.deepEqual(a.g.range, DESK, 'the governor leaves the tier and its range alone')
      // Controls: without the learned gain the clock is believed and nothing is shed or held; without the hold the frames stay late.
      const blind = play({ hz, seconds: 60, gpu: m1, config: { learnGain: false } })
      assert.ok(evenShare(blind, 20_000) < 0.9, `M1 Pro ${hz} Hz control: believing the clock should leave the frames late`)
      const noHold = play({ hz, seconds: 60, gpu: m1, config: { holdRate: false } })
      assert.ok(noHold.frames.at(-1).scale <= 0.35 + 1e-9 && noHold.frames.at(-1).shed === QUALITY_STEPS.length, `M1 Pro ${hz} Hz control: with the gain it reaches its floor and sheds every step (${noHold.frames.at(-1).scale}, ${noHold.frames.at(-1).shed})`)
      assert.ok(evenShare(noHold, 20_000) < 0.9, `M1 Pro ${hz} Hz control: without the hold the frames should stay late`)
      console.log(`res-governor M1 Pro ${hz} Hz: ${fpsOf(end.hold)} fps held after ${(settled / 1000).toFixed(1)} s at scale ${end.scale} with ${end.shed} steps shed, ${(even * 100).toFixed(1)}% even, gain ${a.g.clockGain.toFixed(2)}; ${rate.count} rate, ${scaleMoves.count} scale and ${stepMoves.count} step changes in 5 min (clock believed: ${(evenShare(blind, 20_000) * 100).toFixed(0)}% even, no hold: ${(evenShare(noHold, 20_000) * 100).toFixed(0)}%)`)
    }

    // 11b. The owner's desktop (Intel UHD 770) at Min: an honest clock, the floor reached, every step shed, and the
    // frame still 50 ms. Nothing holds 60, 30 or 20 there; 15 does, evenly, and the scale comes back up inside it.
    {
      const RANGE_MIN = { min: 0.5, max: 1, quality: 0.67 }
      const intel = () => ({ cost: (s, shed) => (34 + 96 * s * s) * (1 - 0.02 * shed), clock: (s, shed) => [96 * s * s * (1 - 0.02 * shed), 34 * (1 - 0.02 * shed)] })
      const a = play({ hz: 60, seconds: 300, gpu: intel, range: RANGE_MIN })
      const rate = moves(a.frames, 'hold'), settled = Math.max(rate.at, 1500), end = a.frames.at(-1)
      assert.ok(end.hold > 0, 'Intel: the governor holds a lower rate')
      assert.ok(settled <= 20_000, `Intel: the rate settled after ${(settled / 1000).toFixed(1)} s (want <= 20)`)
      const even = evenShare(a, settled + 1000)
      assert.ok(even >= 0.99, `Intel: ${(even * 100).toFixed(1)}% of frames even after settling (want >= 99)`)
      assert.equal(fpsOf(end.hold), 15, `Intel: held at ${fpsOf(end.hold)} fps, want 15 (a 50 ms frame does not hold 20)`)
      assert.ok(rate.count <= 2, `Intel: the rate changed ${rate.count} times in five minutes`)
      assert.ok(turns(a.frames, 'scale', settled) + turns(a.frames, 'shed', settled) <= 2, 'Intel: the scale or the steps flapped after the rate settled')
      assert.ok(a.g.clockGain < 1.5, `Intel: an honest clock is not said to under-read by much (gain ${a.g.clockGain.toFixed(2)})`)
      const noHold = play({ hz: 60, seconds: 60, gpu: intel, range: RANGE_MIN, config: { holdRate: false } })
      assert.ok(evenShare(noHold, 20_000) < 0.9, 'Intel control: without the hold the frames should stay late')
      console.log(`res-governor Intel 60 Hz: ${fpsOf(end.hold)} fps held after ${(settled / 1000).toFixed(1)} s at scale ${end.scale} with ${end.shed} steps shed, ${(even * 100).toFixed(1)}% even (no hold: ${(evenShare(noHold, 20_000) * 100).toFixed(0)}%)`)
    }

    // 11c. Coming back up: only on long, clear room, once. The M1 Pro's frame gets three times cheaper after a minute.
    {
      const eased = (t) => { const f = t < 60_000 ? 1 : 0.3; return { cost: (s, shed) => (17 + 25 * s * s) * f * (1 - 0.01 * shed), clock: (s, shed) => [9.4 * s * s * f * (1 - 0.02 * shed), 2.6 * f] } }
      const a = play({ hz: 120, seconds: 300, gpu: eased })
      const ups = a.frames.filter((f, i) => i > 0 && f.hold < a.frames[i - 1].hold)
      assert.ok(ups.length >= 1 && a.frames.at(-1).hold === 0, `return: back at the mode's own rate once the frame is cheap (hold ${a.frames.at(-1).hold})`)
      assert.ok(ups[0].t >= 60_000 + GOVERNOR_DEFAULTS.holdUpMs - 1000, `return: came up after ${((ups[0].t - 60_000) / 1000).toFixed(1)} s of room (want >= ${GOVERNOR_DEFAULTS.holdUpMs / 1000})`)
      assert.ok(moves(a.frames, 'hold').count <= 3, `return: the rate changed ${moves(a.frames, 'hold').count} times`)
      assert.ok(evenShare(a, ups.at(-1).t + 2000) >= 0.99, 'return: even at 60 afterwards')
      // A load that flips between dear and cheap every 20 s never gives 30 s of room: the rate stays where it holds.
      const flip = (t) => { const f = t > 30_000 && Math.floor(t / 20_000) % 2 ? 0.3 : 1; return { cost: (s, shed) => (17 + 25 * s * s) * f * (1 - 0.01 * shed), clock: (s, shed) => [9.4 * s * s * f * (1 - 0.02 * shed), 2.6 * f] } }
      const b = play({ hz: 120, seconds: 300, gpu: flip })
      assert.ok(moves(b.frames, 'hold').count <= 2, `return: a flipping load moved the rate ${moves(b.frames, 'hold').count} times (flapping)`)
      console.log(`res-governor return: 60 again ${((ups[0].t - 60_000) / 1000).toFixed(1)} s after the frame got cheap, ${moves(a.frames, 'hold').count} rate changes; a load flipping every 20 s: ${moves(b.frames, 'hold').count}`)
    }

    // 11d. The main thread is why: fewer pixels would not help, so none are taken, and the frames are still made even.
    {
      const light = () => ({ cost: (s) => 3 + 6 * s * s, clock: (s) => [6 * s * s, 3] })
      const a = play({ hz: 60, seconds: 120, gpu: light, cpu: () => 20 })
      const end = a.frames.at(-1)
      assert.equal(fpsOf(end.hold), 30, `thread: held at ${fpsOf(end.hold)} fps, want 30`)
      assert.equal(moves(a.frames, 'scale').count ? a.frames.some((f, i) => i > 0 && f.scale < a.frames[i - 1].scale) : false, false, 'thread: lowered the scale for a CPU-bound miss')
      assert.ok(Math.abs(a.g.clockGain - 1) < 1e-9, `thread: learned a gain from frames the thread held (${a.g.clockGain})`)
      assert.ok(evenShare(a, moves(a.frames, 'hold').at + 1000) >= 0.99, 'thread: even after the hold')
      // A frame in twelve held by the thread, on a GPU with room: nothing is learned and nothing is held.
      const hitch = play({ hz: 60, seconds: 120, gpu: light, cpu: (t) => (Math.floor(t / 16.6) % 12 === 0 ? 30 : 3) })
      assert.equal(hitch.frames.at(-1).hold, 0, 'hitches: a held frame in twelve lowered the rate')
      assert.ok(Math.abs(hitch.g.clockGain - 1) < 1e-9, `hitches: learned a gain from the thread's own late frames (${hitch.g.clockGain})`)
      // The M1 Pro held at 30, with one frame in six held 45 ms by the thread (the chase's `draw` and `street` laps did
      // this on 2026-12-08, and the governor took them for the GPU's and went on down to 20): the rate stays at 30.
      let k6 = 0
      const rough = play({ hz: 60, seconds: 120, gpu: m1, cpu: () => (++k6 % 6 === 0 ? 45 : 3) })
      assert.equal(fpsOf(rough.frames.at(-1).hold), 30, `hitches at a held rate: ended at ${fpsOf(rough.frames.at(-1).hold)} fps, want 30 (the thread's late frames are not the GPU's)`)
      console.log(`res-governor thread: CPU-bound held at ${fpsOf(end.hold)} fps with the scale kept at ${end.scale}; hitches teach nothing and lower no held rate`)
    }

    // 11e. A tier the player saved is theirs: told once that Auto would do better, where it would. The words are all it does.
    {
      const saved = { fps: 30, tier: 'ultra', autoTier: 'med', autoDetected: false, custom: false, said: null }
      const words = rateHoldNotice(saved)
      assert.ok(typeof words === 'string' && /30/.test(words) && /Auto/.test(words) && words.length <= 80, `saved tier: told, shortly (${words})`)
      assert.equal(rateHoldNotice({ ...saved, said: 'ultra' }), null, 'saved tier: told once a tier')
      assert.equal(rateHoldNotice({ ...saved, autoDetected: true }), null, 'a detected tier is the page\'s own to step down: nothing is said')
      assert.equal(rateHoldNotice({ ...saved, tier: 'med' }), null, 'Auto would pick the same tier: nothing to say')
      assert.equal(rateHoldNotice({ ...saved, tier: 'min', autoTier: 'med' }), null, 'Auto would pick a dearer tier: nothing to say')
      assert.equal(rateHoldNotice({ ...saved, custom: true }), null, 'Custom is left alone')
      console.log(`res-governor saved tier: "${words}" once; the tier is not touched`)
    }

    // 11f. The pacer's hold: a whole number of this display's refreshes, never fewer than the rate's own, let go at 0.
    {
      const meter = createRefreshMeter()
      for (let i = 0, t = 0; i < 64; i++) { t += 1000 / 120; meter.sample(t) }
      const pacer = createFramePacer(60, LOCK_ROUNDING.performance, meter, 30)
      assert.equal(pacer.vsyncs, 2); assert.equal(pacer.held, false)
      pacer.hold(25); assert.equal(pacer.vsyncs, 3); assert.equal(pacer.lockedFps, 40); assert.equal(pacer.held, true)
      pacer.hold(1000 / 30); assert.equal(pacer.vsyncs, 4); assert.equal(pacer.lockedFps, 30)
      pacer.hold(10); assert.equal(pacer.vsyncs, 2, 'a hold shorter than the rate\'s own frame is no hold'); assert.equal(pacer.held, false)
      pacer.hold(0); assert.equal(pacer.vsyncs, 2); assert.equal(pacer.held, false)
      const max = createFramePacer(0, LOCK_ROUNDING.performance, meter)
      max.hold(25); assert.ok(Math.abs(max.interval - 25) < 0.01, 'every-refresh drawing is held too')
      assert.ok(Math.abs(governorBudgetMs({ interval: 1000 / 15, refreshMs: 1000 / 60, refreshKnown: true, rate: 60, mode: 'performance', held: true }) - 1000 / 15) < 0.02, 'a held 15 is the budget')
      console.log('res-governor pacer hold: 60 -> 40 -> 30 on 120 Hz, let go at 0')
    }
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
}

console.log('res-governor: PASS')
