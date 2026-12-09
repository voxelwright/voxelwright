// The dynamic resolution governor (page/res-governor.ts, #704) on synthetic frame-time traces.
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
      // (The whole frame's cost, as gpu-frame-cost.ts gives it where every pass is timed: the model steers.)
      const scaled = l.k * at * at * j * (1 - 0.06 * Math.min(sheds[i - 2] ?? 0, 3))
      g.sample(at, scaled, fixed * j, scaled + fixed * j)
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
  // (The page opens at the Quality scale and climbs to its level in the first seconds, #941: counted apart.)
  const edge = run({ frames: 3600, clocked: false, load: () => ({ k: 15.5 }) })
  const edgeAfter = changesIn(edge.scales, 600, 3600), edgeClimb = changesIn(edge.scales, 0, 600)
  assert.ok(edgeAfter <= 6 && edgeClimb <= 12, `unclocked: ${edgeClimb} changes finding the level and ${edgeAfter} in the 50 s after on a load at the edge`)
  const noHold = run({ frames: 3600, clocked: false, load: () => ({ k: 15.5 }), config: { dropHolds: [0], probeDwell: 1, descendHold: 0 } })
  assert.ok(changesIn(noHold.scales, 600, 3600) > Math.max(12, edgeAfter * 2), `unclocked control: without holds it should saw (${changesIn(noHold.scales, 600, 3600)} vs ${edgeAfter})`)
  console.log(`res-governor unclocked: GPU-bound -> ${gpuBound.scales[1199].toFixed(3)}, CPU-bound held, edge ${edgeClimb} changes finding its level then ${edgeAfter} (no holds: ${changesIn(noHold.scales, 600, 3600)})`)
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
  // (The whole frame's cost, so the model drives; `returnPicture` off, since this case is the floor itself: case 12 holds what happens after it.)
  const heavy = () => ({ sample: (g, at) => g.sample(at, 120 * at * at, 6, 120 * at * at + 6) })
  const FLOOR = { returnPicture: false }
  const settle = (g, budget, frames = 900) => { for (let i = 0; i < frames; i++) { if (i % 3 === 0) heavy().sample(g, g.scale); g.frame({ budgetMs: budget, intervalMs: budget * 2, workCpuMs: 2 }) } }
  const drive = createGovernor(TSR, FLOOR)
  settle(drive, B60)
  assert.equal(drive.scale, 0.35, `Performance with TSR drives to its floor (got ${drive.scale})`)
  assert.equal(drive.floor, 0.35, `Governor.floor exposes driveMin in drive role (got ${drive.floor})`)
  assert.ok(drive.lateShare > 0.5, `Governor.lateShare tracks late intervals in clocked drive role (got ${drive.lateShare})`)
  assert.equal(drive.range.driveMin, 0.35)
  const plain = createGovernor(RANGE, FLOOR)
  settle(plain, B60)
  assert.equal(plain.scale, 0.5, `without driveMin Performance stops at min (got ${plain.scale})`)
  assert.equal(plain.floor, 0.5)
  const guard = createGovernor(TSR, FLOOR)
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
    const { BUDGETS, setBudgetTier } = await import('../page/bay.ts')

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
    // #957: an M1 Pro whose boot probe reads `min` gets the `igpu` budget, and a player who then picks Medium has the
    // upscaler on. Its resolve must be the prepared one there (taa.ts: the output-size pass reads one packed texture),
    // not the legacy pass that reads every raw buffer for every output pixel: 2 ms a frame at 1280 by 720 on that Mac.
    assert.equal(BUDGETS.igpu.taaPrepared, true, 'an integrated GPU resolves through the prepared path')
    for (const tier of ['tablet', 'desktop', 'ultra']) assert.equal(BUDGETS[tier].taaPrepared, true, `${tier} resolves through the prepared path`)
    // (A phone and a headset keep the single pass: the prepared path's two render-size textures are 32 B a texel.)
    for (const tier of ['phone', 'xr']) assert.equal(BUDGETS[tier].taaPrepared, false, `${tier} keeps the single-pass resolve`)
    console.log('res-governor #903 guards: PASS (budget, refresh meter, phone ultra floor & VRAM caps)')
  } finally {
    if (prevLoc === undefined) delete globalThis.location
    else globalThis.location = prevLoc
  }
}

// ── 11 to 15 (#941): the governor acts on what a frame costs the GPU, and only where acting buys the rate. ─────────
/**
 * A machine played frame by frame. `gpu(i, s, shed)` is what the frame truly costs the GPU (`ms`, of which `scaled` is
 * the march's, growing with the pixels); the frame clock reads `seen` of it. `kind`: 'whole' (every pass timed, so the
 * sample carries the frame's cost: gpu-frame-cost.ts), 'partial' (the frame clock alone: a tile-based GPU) or 'none'
 * (a phone). `thread(i)` is the thread's own work, ms. A frame is shown on the first refresh after the GPU and the
 * thread are both done, so intervals are whole refreshes, as a display gives them. Readings come two frames late.
 */
function play({ frames, gpu, kind = 'whole', seen = () => 1, thread = () => 3, refresh = B60, budget = B60, range = RANGE, config = {}, start, arriving = () => false, whole }) {
  const g = createGovernor(range, config)
  if (start !== undefined) { g.pin(start); g.unpin() }
  const scales = [], sheds = [], costs = [], gaps = [], paces = [], drawn = []
  let prevWork = 3, work = 3
  for (let i = 0; i < frames; i++) {
    const s = g.scale, cost = gpu(i, s, g.shed)
    drawn.push({ s, cost })
    if (kind !== 'none' && i >= 2) {
      const d = drawn[i - 2], sees = seen(i)
      // (The third argument is what the frame clock's own fixed passes read: main's governor, which knows no fourth, steers on it.)
      if (kind === 'partial') { if (i % 3 === 0) g.sample(d.s, d.cost.scaled * sees, (d.cost.ms - d.cost.scaled) * sees) }
      else if (i % 3 !== 0) g.sample(d.s, d.cost.scaled * sees, (d.cost.ms - d.cost.scaled) * sees, whole ? whole(d.cost, sees) : d.cost.ms)
    }
    const now = thread(i)
    const gap = Math.max(Math.ceil(budget / refresh - 1e-9), Math.ceil(Math.max(cost.ms, prevWork) / refresh - 1e-9)) * refresh
    work += (now - work) * 0.05
    g.frame({ budgetMs: budget, intervalMs: gap, workCpuMs: work, heldMs: prevWork, refreshMs: refresh, arriving: arriving(i) })
    prevWork = now
    scales.push(g.scale); sheds.push(g.shed); costs.push(cost.ms); gaps.push(gap); paces.push(g.paceMs)
  }
  return { g, scales, sheds, costs, gaps, paces }
}
const shareOf = (xs, from, to, test) => { let n = 0; for (let i = from; i < to; i++) if (test(xs[i])) n++; return n / Math.max(1, to - from) }
const firstAt = (from, to, test) => { for (let i = from; i < to; i++) if (test(i)) return i - from; return Infinity }

// ── 11. An immediate GPU over the frame whose clock reads 60% of the truth: the picture comes down until it fits. ──
{
  // The ROG Ally at Medium, measured 2026-12-08: the passes add up to 22 ms near full scale where the frame clock's
  // model read 13.4. The march is 16.7 ms at scale 1; of the other 10.6, half shrinks with the pixels (the model does
  // not know that: it takes all of it as fixed, and reads again at each scale).
  const ally = (_i, s, shed) => ({ ms: 5.3 + 22 * s * s - 0.4 * shed, scaled: 16.7 * s * s })
  const a = play({ frames: 1800, gpu: ally, seen: () => 0.6, start: 1 })
  const fits = firstAt(0, 1800, (i) => a.costs[i] <= B60)
  assert.ok(fits <= 30, `whole cost: the frame fits after ${fits} frames (want <= 30)`)
  assert.ok(a.g.whole, 'whole cost: the governor steers on the frame\'s whole cost')
  assert.equal(shareOf(a.costs, 120, 1800, (c) => c > B60), 0, 'whole cost: frames over the budget after two seconds')
  assert.equal(shareOf(a.gaps, 120, 1800, (g) => g > B60 + 1), 0, 'whole cost: late frames after two seconds')
  assert.ok(changesIn(a.scales, 300, 1800) <= 2, `whole cost: ${changesIn(a.scales, 300, 1800)} changes after settling`)
  assert.ok(a.scales[1799] >= 0.55 && a.sheds[1799] === 0, `whole cost: settles near the scale that fits (0.635), not at the floor (got ${a.scales[1799]}, ${a.sheds[1799]} steps shed)`)
  // One dear frame in fifty (40 ms more, in passes that are not the march's: the Ally's one frame in a hundred read 40
  // to 48 ms) moves nothing: a lone dear reading is held back until the next agrees.
  const spiky = (i, s, shed) => ({ ms: 5.3 + 22 * s * s - 0.4 * shed + (i % 50 === 7 ? 40 : 0), scaled: 16.7 * s * s })
  const calm = play({ frames: 1800, gpu: spiky, seen: () => 0.6, start: 1 })
  assert.ok(changesIn(calm.scales, 300, 1800) <= 2, `whole cost: ${changesIn(calm.scales, 300, 1800)} changes for a lone dear frame every 50`)
  const chased = play({ frames: 1800, gpu: spiky, seen: () => 0.6, start: 1, config: { outlierRatio: Infinity } })
  assert.ok(changesIn(chased.scales, 300, 1800) > 10, `whole cost control: every reading believed, the dear frames should move the scale (${changesIn(chased.scales, 300, 1800)} changes)`)
  // Control: told that the frame clock's 60% is the whole frame, it believes 13 ms and leaves a 27 ms frame alone.
  const fooled = play({ frames: 1800, gpu: ally, seen: () => 0.6, start: 1, whole: (cost, sees) => cost.ms * sees })
  assert.ok(shareOf(fooled.costs, 120, 1800, (c) => c > B60) > 0.9, 'whole cost control: a clock that reads 60% should leave the frame over budget')
  console.log(`res-governor whole cost: a 27 ms frame read as 16 fits in ${fits} frames and settles at ${a.scales[1799]} (the clock's 60% believed: stays at ${fooled.scales[1799]}, ${fooled.costs[1799].toFixed(1)} ms); a lone dear frame in fifty: ${changesIn(calm.scales, 300, 1800)} changes (believed: ${changesIn(chased.scales, 300, 1800)})`)
}

// ── 12. A tile-based GPU that cannot fit at the floor: the picture is given back, at the rate the floor gives. ──────
{
  // The M1 Pro at Medium, measured 2026-12-08: the frame fits 12.8 ms + 30.8 ms x scale^2 (20.5 at the 0.5 floor, so
  // no picture reaches 60), and its clock reads a quarter of that. The steps save 0.3 ms each.
  const m1 = (load) => (i, s, shed) => ({ ms: (12.8 + 30.8 * s * s - 0.3 * shed) * load(i), scaled: 30.8 * s * s * load(i) })
  const a = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8 })
  const floorGap = 2 * B60
  const visited = a.sheds.filter((n) => n > 0).length, back = firstAt(0, 3600, (i) => a.paces[i] > 0 && a.sheds[i] === 0 && a.scales[i] >= 0.7)
  assert.ok(Math.max(...a.sheds) === QUALITY_STEPS.length && Math.min(...a.scales) === 0.5, 'floor: it goes to the floor and sheds every step before it gives up the frame')
  assert.ok(Math.abs(a.g.paceMs - floorGap) < 0.01, `floor: the picture is fitted to the frame the floor gives (33.3 ms, got ${a.g.paceMs})`)
  assert.ok(a.sheds[3599] === 0 && a.scales[3599] >= 0.7, `floor: the picture comes back (scale ${a.scales[3599]}, ${a.sheds[3599]} steps shed)`)
  assert.ok(back <= 900, `floor: back within ${back} frames (want <= 900: 30 s at the 30 a second it runs at)`)
  assert.ok(visited <= 300, `floor: ${visited} frames with steps shed`)
  assert.ok(shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1) <= 0.01, `floor: ${shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1)} of frames slower than the floor's after it settles`)
  assert.ok(changesIn(a.scales, 1800, 3600) <= 2, `floor: ${changesIn(a.scales, 1800, 3600)} changes in the last 30 s`)
  // Control: without the return it sits at the floor with every step shed, for the same 30 a second.
  const stuck = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8, config: { returnPicture: false } })
  assert.ok(stuck.scales[3599] === 0.5 && stuck.sheds[3599] === QUALITY_STEPS.length && stuck.gaps[3599] === a.gaps[3599], 'floor control: without the return the picture stays given up, at the same rate')
  // The cost halves (the chase ends): the clock's own drop sends one short visit to the floor, the frames come on
  // time there, and the mode's frame is back within seconds.
  const eased = play({ frames: 4200, gpu: m1((i) => (i < 2400 ? 1 : 0.5)), kind: 'partial', seen: () => 0.25, start: 0.8 })
  const again = firstAt(2400, 4200, (i) => eased.paces[i] === 0 && eased.gaps[i] <= B60 + 1)
  assert.ok(again <= 180, `floor: the mode's frame is back ${again} frames after the cost halves (want <= 180)`)
  assert.ok(shareOf(eased.gaps, 3000, 4200, (g) => g > B60 + 1) <= 0.02 && eased.sheds[4199] === 0, 'floor: and it holds, with the steps back')
  // The clock drops and the frame does not (what the clock times got cheaper, the rest did not): the visit finds the
  // frames still late and goes straight back to the picture it had.
  const fooled = play({ frames: 4200, gpu: m1(() => 1), kind: 'partial', seen: (i) => (i < 2400 ? 0.25 : 0.17), start: 0.8 })
  const went = firstAt(2400, 4200, (i) => fooled.scales[i] === 0.5 && fooled.sheds[i] === QUALITY_STEPS.length)
  const home = firstAt(2400 + went, 4200, (i) => fooled.sheds[i] === 0 && Math.abs(fooled.scales[i] - fooled.scales[2399]) < 1e-9)
  assert.ok(Number.isFinite(went) && home <= GOVERNOR_DEFAULTS.visitFrames + 1, `floor: a visit that finds the frames late is over in ${home} frames`)
  assert.ok(fooled.sheds.slice(2400 + went + home).every((n) => n === 0) && Math.abs(fooled.g.paceMs - floorGap) < 0.01, 'floor: and is not made again for the same cost')
  console.log(`res-governor floor: 20.5 ms at the floor of a 60 target: back at scale ${a.scales[3599]} with no step shed after ${back} frames, ${visited} with steps shed (no return: ${stuck.scales[3599]}, ${stuck.sheds[3599]} shed); cost halved: 60 again in ${again} frames; a visit that fails: ${home} frames`)
}

// ── 13. Late frames the thread made change nothing. ────────────────────────────────────────────────────────────────
{
  // A cheap GPU (10 ms at full scale) and a thread that takes 28 ms every third frame (the Ally's `steer` and `draw`
  // laps read 25 and 37 ms at worst): a third of the intervals are two refreshes, and fewer pixels would not shorten one.
  const cheap = (_i, s) => ({ ms: 6 + 4 * s * s, scaled: 4 * s * s })
  const thread = (i) => (i % 3 === 0 ? 28 : 3)
  for (const kind of ['partial', 'none']) {
    const a = play({ frames: 1800, gpu: cheap, kind, thread, start: 1 })
    assert.ok(shareOf(a.gaps, 0, 1800, (g) => g > B60 + 1) > 0.3, 'thread: the frames are late')
    assert.ok(Math.min(...a.scales) === 1 && Math.max(...a.sheds) === 0, `thread (${kind}): the picture moved for late frames the thread made (scale ${Math.min(...a.scales)}, ${Math.max(...a.sheds)} steps)`)
    // Control: counted like any late frame, they take the picture down.
    const blamed = play({ frames: 1800, gpu: cheap, kind, thread, start: 1, config: { heldShare: Infinity } })
    assert.ok(Math.min(...blamed.scales) < 1, `thread control (${kind}): with every late frame counted the scale should fall`)
  }
  // And the same late frames from the GPU do move it.
  const gpuLate = play({ frames: 1800, gpu: (i, s) => ({ ms: (i % 3 === 0 ? 14 : 6) + 10 * s * s, scaled: 10 * s * s }), kind: 'none', start: 1 })
  assert.ok(Math.min(...gpuLate.scales) < 1, 'thread: late frames the GPU made should lower the scale')
  console.log(`res-governor thread: a 28 ms lap every third frame moves nothing (counted as the GPU's: down to ${Math.min(...play({ frames: 1800, gpu: cheap, kind: 'none', thread, start: 1, config: { heldShare: Infinity } }).scales)})`)
}

// ── 14. A load that goes away: the picture is back within seconds, no slower than it came down. And nothing is
//       learned while the world arrives. ────────────────────────────────────────────────────────────────────────────
{
  // 17 ms at full scale; for ten seconds the view is five times dearer (20 ms at the floor: steps are shed), then not.
  const burst = (i, s, shed) => { const k = i >= 300 && i < 900 ? 60 : 12; return { ms: 5 + k * s * s - (k > 12 ? 1.2 : 0.2) * shed, scaled: k * s * s } }
  const a = play({ frames: 1800, gpu: burst, start: 1 })
  const before = a.scales[299], deepest = Math.max(...a.sheds)
  // (Down: until the last step it shed for the load. Back: every step given back and the scale where it was.)
  const down = firstAt(300, 900, (i) => a.sheds[i] === deepest)
  const up = firstAt(900, 1800, (i) => a.sheds[i] === 0 && a.scales[i] >= before - 0.05)
  assert.ok(deepest >= 3 && a.scales[899] === 0.5, `recover: the load took it to the floor with ${deepest} steps shed`)
  assert.ok(up <= 300, `recover: back in ${up} frames (want <= 300: five seconds)`)
  assert.ok(up <= down + 60, `recover: back in ${up} frames, down in ${down}: never slower to recover than to react`)
  assert.equal(shareOf(a.costs, 900, 1800, (c) => c > B60), 0, 'recover: frames over the budget on the way back')
  // Control: with the old raise (0.05 a step) and the old dwell before a step is given back (240 frames) it takes far longer.
  const slow = play({ frames: 3600, gpu: burst, start: 1, config: { maxRaise: 0.05, restoreDwell: 240 } })
  const slowUp = firstAt(900, 3600, (i) => slow.sheds[i] === 0 && slow.scales[i] >= before - 0.05)
  assert.ok(slowUp > up * 2, `recover control: the old dwells should be slow (${slowUp} against ${up})`)
  // Steering on intervals (no clock) nothing says the load has gone but a probe: its probes had failed twice under
  // the load, so the next comes up to 480 frames on. From the probe that finds room it comes back as quickly as it came down.
  const paced = play({ frames: 2400, gpu: burst, kind: 'none', start: 1 })
  const pacedDown = firstAt(300, 900, (i) => paced.gaps[i] <= B60 + 1 && paced.gaps[i + 1] <= B60 + 1 && paced.gaps[i + 2] <= B60 + 1)
  const found = firstAt(900, 2400, (i) => paced.sheds[i] < paced.sheds[899] || paced.scales[i] > paced.scales[899])
  const pacedUp = firstAt(900, 2400, (i) => paced.sheds[i] === 0 && paced.scales[i] >= paced.scales[299] - 0.1)
  assert.ok(found <= 480 && pacedUp - found <= pacedDown + 240, `recover: on intervals, down in ${pacedDown} frames; room found ${found} frames after the load went, back ${pacedUp - found} after that`)
  // While the world arrives (ten seconds of loading at 40 ms a frame) nothing moves and nothing is learned.
  const loading = play({ frames: 1200, gpu: (i, s) => ({ ms: (i < 600 ? 40 : 6) + 6 * s * s, scaled: 6 * s * s }), start: 0.8, arriving: (i) => i < 600 })
  assert.ok(loading.scales.slice(0, 600).every((v) => v === 0.8) && Math.max(...loading.sheds) === 0, 'arriving: the picture moved while the world was arriving')
  assert.ok(Math.min(...loading.scales) >= 0.8, `arriving: what loading cost was held against the game afterwards (down to ${Math.min(...loading.scales)})`)
  const counted = play({ frames: 1200, gpu: (i, s) => ({ ms: (i < 600 ? 40 : 6) + 6 * s * s, scaled: 6 * s * s }), start: 0.8 })
  assert.ok(Math.min(...counted.scales) < 0.8, 'arriving control: counted, the loading should take the picture down')
  console.log(`res-governor recover: down in ${down} frames, back in ${up} (old dwells: ${slowUp}); on intervals down in ${pacedDown}, room found after ${found}, back ${pacedUp - found} later; loading moves nothing (counted: down to ${Math.min(...counted.scales)})`)
}

// ── 14b. A whole cost no picture fits: the frame the floor gives is read off the model, and let go when it fits. ────
{
  // 24 ms at the floor of a 60 target (20.5 with every step shed), then half of that.
  const dear = (i, s, shed) => { const load = i < 1800 ? 1 : 0.5; return { ms: (14 + 40 * s * s - 0.5 * shed) * load, scaled: 40 * s * s * load } }
  const a = play({ frames: 3000, gpu: dear, start: 1 })
  assert.ok(Math.abs(a.paces[1799] - 2 * B60) < 0.01, `whole floor: fitted to the floor's frame (got ${a.paces[1799]})`)
  // (To the aim of the floor's frame, 28.3 ms: scale 0.6 with one step still shed is 27.9.)
  assert.ok(a.sheds[1799] <= 1 && a.scales[1799] >= 0.575, `whole floor: the picture comes back (scale ${a.scales[1799]}, ${a.sheds[1799]} shed)`)
  assert.ok(Math.max(...a.sheds.slice(0, 1800)) === QUALITY_STEPS.length, 'whole floor: only after every step was shed at the floor')
  assert.ok(shareOf(a.gaps, 1200, 1800, (g) => g > 2 * B60 + 1) === 0, 'whole floor: no frame slower than the floor gives')
  const again = firstAt(1800, 3000, (i) => a.paces[i] === 0 && a.gaps[i] <= B60 + 1)
  assert.ok(again <= 120, `whole floor: the mode's frame is back ${again} frames after the cost halves (want <= 120)`)
  assert.equal(shareOf(a.gaps, 2100, 3000, (g) => g > B60 + 1), 0, 'whole floor: and holds')
  console.log(`res-governor whole floor: 20.5 ms with everything shed: back at ${a.scales[1799]} with ${a.sheds[1799]} step shed for the floor's 30; cost halved: 60 again in ${again} frames`)
}

// ── 15. Every pass stamped (page/gpu-frame-cost.ts), on stand-in GPU classes. ─────────────────────────────────────
{
  const g = globalThis, had = { e: g.GPUCommandEncoder, u: g.GPUBufferUsage, m: g.GPUMapMode }
  g.GPUBufferUsage = { QUERY_RESOLVE: 1, COPY_SRC: 2, COPY_DST: 4, MAP_READ: 8 }
  g.GPUMapMode = { READ: 1 }
  const begun = []
  g.GPUCommandEncoder = class {
    beginRenderPass(d) { begun.push(d.timestampWrites ? { ...d.timestampWrites } : null); return {} }
    beginComputePass(d) { begun.push(d?.timestampWrites ? { ...d.timestampWrites } : null); return {} }
    resolveQuerySet(set, _first, _count, into) { into.from = set }
    copyBufferToBuffer(src, _a, dst) { dst.from = src.from }
  }
  try {
    const stamps = new Map()
    const device = {
      lost: new Promise(() => {}),
      createQuerySet: (d) => ({ ...d }),
      createBuffer: (d) => ({ ...d, mapAsync() { return Promise.resolve() }, getMappedRange() { const out = new BigUint64Array(d.size / 8); out.set((stamps.get(this.from) ?? []).slice(0, out.length)); return out.buffer }, unmap() {} }),
      createCommandEncoder: () => new g.GPUCommandEncoder(),
    }
    const { createFrameCost, passesInOrder } = await import('../page/gpu-frame-cost.ts')
    assert.ok(passesInOrder({ vendor: 'amd' }, '') && passesInOrder({ vendor: 'nvidia' }, '') && passesInOrder({ vendor: 'intel' }, ''), 'frame cost: the vendors known to draw passes in order')
    assert.ok(!passesInOrder({ vendor: 'apple' }, '') && !passesInOrder({ vendor: 'qualcomm' }, '') && !passesInOrder({ vendor: '' }, '') && !passesInOrder(undefined, ''), 'frame cost: a tile-based or unknown adapter is not timed pass by pass')
    assert.ok(!passesInOrder({ vendor: 'intel' }, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)') && passesInOrder({ vendor: 'amd' }, 'Mozilla/5.0 (X11; Linux x86_64)'), 'frame cost: never on an Apple platform (Metal)')
    const got = [], offs = []
    const cost = createFrameCost({ device, isLost: () => false, faults: [], onCost: (scale, sumMs, spanMs) => got.push({ scale, sumMs, spanMs }), onOff: (why) => offs.push(why) })
    const settle = () => new Promise((done) => setTimeout(done, 5))
    const ms = (n) => BigInt(Math.round(n * 1e6))
    // A frame of four passes over two encoders: each gets its own pair, the caller's descriptor is left as it was,
    // a pass with its own stamps keeps them, and a pass begun after the frame's resolve is not stamped.
    assert.equal(cost.begin(false), true)
    const early = device.createCommandEncoder(), main = device.createCommandEncoder()
    const d1 = { label: 'far' }, own = { label: 'march', timestampWrites: { querySet: {}, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } }
    early.beginRenderPass(d1); main.beginComputePass(); main.beginRenderPass(own); main.beginComputePass({ label: 'taa' })
    assert.deepEqual(begun.map((w) => w && [w.beginningOfPassWriteIndex, w.endOfPassWriteIndex]), [[0, 1], [2, 3], [0, 1], [4, 5]], 'frame cost: a pair of queries a pass, in the order begun')
    assert.ok(begun[0].querySet === begun[1].querySet && begun[2].querySet === own.timestampWrites.querySet && d1.timestampWrites === undefined, 'frame cost: one set a frame, a pass\'s own stamps kept, the caller\'s descriptor left as it was')
    // Stamps across a 32-bit carry: 1 ms, 2 ms and 0.5 ms of passes in a stretch of 3.8.
    const t0 = (1n << 32n) - ms(0.5)
    stamps.set(begun[0].querySet, [t0, t0 + ms(1), t0 + ms(1.2), t0 + ms(3.2), t0 + ms(3.3), t0 + ms(3.8)])
    cost.resolve(main, 0.8); cost.submitted()
    main.beginRenderPass({ label: 'late' })
    await settle()
    assert.deepEqual(got, [{ scale: 0.8, sumMs: 3.5, spanMs: 3.8 }], `frame cost: the passes added up, with the scale drawn at (${JSON.stringify(got)})`)
    assert.equal(begun.at(-1), null, 'frame cost: a pass begun after the frame\'s resolve is not stamped')
    assert.equal(cost.state(B60).missed, 2, 'frame cost: passes it did not stamp are counted')
    // A frame the frame clock times is not opened, and a frame whose stamps are older than the last read is not believed.
    assert.equal(cost.begin(true), false)
    device.createCommandEncoder().beginRenderPass(d1)
    assert.equal(begun.at(-1), null, 'frame cost: nothing is stamped in a frame the frame clock times')
    cost.begin(false); const stale = device.createCommandEncoder(); stale.beginRenderPass(d1); cost.resolve(stale, 1); cost.submitted()
    await settle()
    assert.equal(got.length, 1, 'frame cost: stale stamps are not a reading')
    // Pass times that add up to more than the stretch they lie in (a tile-based GPU): it turns itself off.
    let at = t0 + ms(100)
    for (let i = 0; i < 12 && cost.on; i++) {
      cost.begin(false)
      const e = device.createCommandEncoder(); e.beginRenderPass(d1); e.beginRenderPass(d1); e.beginRenderPass(d1)
      stamps.set(begun.at(-1).querySet, [at, at + ms(10), at + ms(1), at + ms(11), at + ms(2), at + ms(12)])
      at += ms(20)
      cost.resolve(e, 1); cost.submitted()
      await settle()
    }
    assert.ok(!cost.on && offs.length === 1 && /overlap/.test(offs[0]), `frame cost: overlapping pass times turn it off (${offs[0]})`)
    assert.equal(cost.begin(false), false, 'frame cost: and no frame is stamped after')
    // What the wrapper costs the thread: a pass begun through it against one begun plainly (the stand-in's own time in both).
    const cost2 = createFrameCost({ device, isLost: () => false, faults: [], onCost: () => {}, onOff: () => {} })
    const N = 200000, plain = device.createCommandEncoder()
    begun.length = 0
    let t = performance.now()
    for (let i = 0; i < N; i++) { plain.beginRenderPass(d1); if (begun.length > 64) begun.length = 0 }
    const plainNs = (performance.now() - t) / N * 1e6
    let stamped = 0
    for (let n = 0; n < N / 50; n++) {
      cost2.begin(false)
      const e = device.createCommandEncoder()
      t = performance.now()
      for (let i = 0; i < 50; i++) e.beginRenderPass(d1)
      stamped += performance.now() - t
      cost2.resolve(e, 1)
      begun.length = 0
    }
    const stampedNs = stamped / N * 1e6
    assert.ok(stampedNs - plainNs < 2000, `frame cost: stamping a pass costs the thread ${(stampedNs - plainNs).toFixed(0)} ns (want under 2000: 0.1 ms for a frame of 50)`)
    console.log(`res-governor frame cost: every pass stamped, stale and overlapping stamps refused; ${Math.max(0, stampedNs - plainNs).toFixed(0)} ns of the thread a pass (${(Math.max(0, stampedNs - plainNs) * 50 / 1e6).toFixed(4)} ms for a frame of 50)`)
  } finally {
    g.GPUCommandEncoder = had.e; g.GPUBufferUsage = had.u; g.GPUMapMode = had.m
  }
}

console.log('res-governor: PASS')
