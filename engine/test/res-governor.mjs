// The dynamic resolution governor (page/res-governor.ts, #704) on synthetic frame-time traces.
// A simulated GPU costs `fixed + K(t) * scale^2` ms a frame; the clock's readings arrive two frames late on every third
// frame, tagged with the scale their frame was drawn at, as main.ts's clock gives them. Each case also runs with the
// mechanism it covers turned off and asserts that run fails, so the case holds that mechanism and not luck.
// Cases 22 to 28 (#941) are the governor's lock on the pacer: `play` then draws no sooner than `lockMs`, as the page's
// pacer does, and `swapChain` gives the intervals a browser's swap chain does where one frame alone does not say.
import strict from 'node:assert/strict'
import { createGovernor, GOVERNOR_DEFAULTS, QUALITY_STEPS } from '../page/res-governor.ts'

// `RES_GOVERNOR_COLLECT=1` runs every assertion and counts the ones that fail (to say how many an older governor
// fails); else the first failure stops the run, as an assertion does.
const failures = []
const assert = process.env.RES_GOVERNOR_COLLECT === '1'
  ? Object.fromEntries(['ok', 'equal', 'deepEqual'].map((name) => [name, (...args) => { try { strict[name](...args) } catch (err) { failures.push(String(err.message).split('\n')[0]) } }]))
  : strict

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
    // (`returnPicture` off: this case is the way down. A fixed 80 ms interval is a floor that buys nothing, and case 12 holds what follows that.)
    const healthy = createGovernor({ min: 0.5, max: 1, quality: 0.67 }, { returnPicture: false })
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
function play({ frames, gpu, kind = 'whole', seen = () => 1, thread = () => 3, refresh = B60, budget = B60, range = RANGE, config = {}, start, arriving = () => false, whole, interval, reads = () => true, clock, during, waits, slowest, pacer = true }) {
  // (`interval(i, cost, prevWork)`: the frame's interval where the display's rule below is not the case; `reads(i, cost)`:
  // whether a whole reading comes for that frame; `clock(cost)`: what a partial clock reads, `[march, fixed]`;
  // `during(i, g)`: called before each frame; `waits(i, cost)`: how long after its refresh the frame began, ms;
  // `slowest`: Quality's lock on this display, ms; `pacer: false`: a pacer that is never asked for the governor's lock.)
  const g = createGovernor(range, config)
  if (start !== undefined) { g.pin(start); g.unpin() }
  const scales = [], sheds = [], costs = [], gaps = [], paces = [], locks = [], drawn = []
  let prevWork = 3, work = 3
  for (let i = 0; i < frames; i++) {
    const s = g.scale, cost = gpu(i, s, g.shed)
    drawn.push({ s, cost })
    if (kind !== 'none' && i >= 2) {
      const d = drawn[i - 2], sees = seen(i)
      // (The third argument is what the frame clock's own fixed passes read: main's governor, which knows no fourth, steers on it.)
      if (kind === 'partial') { if (i % 3 === 0) { const c = clock ? clock(d.cost) : [d.cost.scaled * sees, (d.cost.ms - d.cost.scaled) * sees]; g.sample(d.s, c[0], c[1]) } }
      else if (i % 3 !== 0 && reads(i, d.cost)) g.sample(d.s, d.cost.scaled * sees, (d.cost.ms - d.cost.scaled) * sees, whole ? whole(d.cost, sees) : d.cost.ms)
    }
    during?.(i, g)
    const now = thread(i)
    // (The pacer draws no sooner than the mode's frame, or the lock the governor asked it for: `lockMs`, #941.)
    const lock = pacer ? g.lockMs ?? 0 : 0
    const gap = interval ? interval(i, cost, prevWork, lock) : Math.max(Math.ceil(Math.max(budget, lock) / refresh - 1e-9), Math.ceil(Math.max(cost.ms, prevWork) / refresh - 1e-9)) * refresh
    work += (now - work) * 0.05
    g.frame({ budgetMs: budget, intervalMs: gap, workCpuMs: work, heldMs: prevWork + (waits ? waits(i, cost) : 0), workMs: prevWork, refreshMs: refresh, slowestMs: slowest, arriving: arriving(i) })
    prevWork = now
    scales.push(g.scale); sheds.push(g.shed); costs.push(cost.ms); gaps.push(gap); paces.push(g.paceMs); locks.push(g.lockMs ?? 0)
  }
  return { g, scales, sheds, costs, gaps, paces, locks }
}
/** Frames at which a visit to the floor begins (every step shed at once at the floor), from `from`. */
const visitsOf = (a, from = 1) => { const at = []; for (let i = Math.max(1, from); i < a.sheds.length; i++) if (a.sheds[i] === QUALITY_STEPS.length && a.sheds[i - 1] < QUALITY_STEPS.length - 1) at.push(i); return at }
const shareOf = (xs, from, to, test) => { let n = 0; for (let i = from; i < to; i++) if (test(xs[i])) n++; return n / Math.max(1, to - from) }
const firstAt = (from, to, test) => { for (let i = from; i < to; i++) if (test(i)) return i - from; return Infinity }
/** Milliseconds from frame `from` to frame `to` of a play. */
const msOf = (a, from, to) => { let ms = 0; for (let i = Math.max(0, from); i < Math.min(to, a.gaps.length); i++) ms += a.gaps[i]; return ms }
/** The share of a play's gaps from `from` within half a refresh of their usual one: the play gate's `evenShare`. */
const evenOf = (a, from, to = a.gaps.length, refresh = B60) => { const xs = a.gaps.slice(from, to), usual = [...xs].sort((x, y) => x - y)[xs.length >> 1]; return xs.filter((g) => Math.abs(g - usual) <= refresh / 2).length / xs.length }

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
  const decided = a.paces.findIndex((p) => p > 0), visits = visitsOf(a, decided)
  assert.ok(Math.max(...a.sheds) === QUALITY_STEPS.length && Math.min(...a.scales) === 0.5, 'floor: it goes to the floor and sheds every step before it gives up the frame')
  assert.ok(Math.abs(a.g.paceMs - floorGap) < 0.01 && a.g.given, `floor: the picture is fitted to the frame the floor gives (33.3 ms, got ${a.g.paceMs})`)
  assert.ok(a.sheds[3599] === 0 && a.scales[3599] >= 0.7, `floor: the picture comes back (scale ${a.scales[3599]}, ${a.sheds[3599]} steps shed)`)
  assert.ok(back <= 900, `floor: back within ${back} frames (want <= 900: 30 s at the 30 a second it runs at)`)
  // One visit decides (every step shed at once for half a second, not seven steps over four), and the floor is asked
  // again after 10 s, 20 s more and 40 s more (at 30 a second: 300, 600 and 1200 frames), each visit half a second.
  assert.ok(decided <= 240, `floor: decided after ${decided} frames (want <= 240: the way down and one visit)`)
  assert.ok(visited <= 120, `floor: ${visited} frames with steps shed (want <= 120 in two minutes)`)
  assert.deepEqual(visits.map((at, n) => Math.round((at - (n ? visits[n - 1] : decided)) / 150)), [2, 4, 8], `floor: asked again after ${visits.map((at, n) => at - (n ? visits[n - 1] : decided)).join(', ')} frames (want about 300, 600, 1200)`)
  assert.ok(shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1) <= 0.01, `floor: ${shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1)} of frames slower than the floor's after it settles`)
  assert.ok(changesIn(a.scales, 1800, 3600) <= 2 * visits.filter((at) => at >= 1800).length + 2, `floor: ${changesIn(a.scales, 1800, 3600)} changes in the last 30 s`)
  // Its dwells are counted in frames of the mode's rate: the climb at the floor's 30 a second is no slower than at 60
  // (0.05 every half second: four raises from the floor to 0.7).
  const climbed = firstAt(decided, 3600, (i) => a.scales[i] >= 0.7)
  assert.ok(climbed <= 90, `floor: from the floor to 0.7 in ${climbed} frames at 30 a second (want <= 90; counted in frames it was 120 and more)`)
  // A frame also begins long after its refresh when it is the GPU that is behind (10 ms here, on every late frame): that
  // is not the thread's hand in it. Read as such, the M1 Pro's floor was taken for the thread's doing: the frame stayed
  // the mode's, the picture rose until most frames were late against it, and one frame in eight took three refreshes.
  const behind = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8, waits: (_i, cost) => (cost.ms > B60 ? 10 : 0) })
  assert.ok(Math.abs(behind.g.paceMs - floorGap) < 0.01 && shareOf(behind.gaps, 1800, 3600, (g) => g > floorGap + 1) <= 0.01, `floor: a GPU that is behind is not the thread's hand (fitted to ${behind.g.paceMs.toFixed(1)} ms, ${shareOf(behind.gaps, 1800, 3600, (g) => g > floorGap + 1)} of frames slower than the floor's)`)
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
  // (Not again for the same cost: the next is the timed one, and each that finds the floor late makes the wait longer.)
  const after = visitsOf(fooled, 2400 + went + home)
  assert.ok((after.length === 0 || after[0] - (2400 + went) >= 300) && Math.abs(fooled.g.paceMs - floorGap) < 0.01, `floor: and is not made again for the same cost (next ${after[0] - (2400 + went)} frames on)`)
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
    const blamed = play({ frames: 1800, gpu: cheap, kind, thread, start: 1, config: { heldShare: Infinity, jointShare: Infinity } })
    assert.ok(Math.min(...blamed.scales) < 1, `thread control (${kind}): with every late frame counted the scale should fall`)
  }
  // And the same late frames from the GPU do move it.
  const gpuLate = play({ frames: 1800, gpu: (i, s) => ({ ms: (i % 3 === 0 ? 14 : 6) + 10 * s * s, scaled: 10 * s * s }), kind: 'none', start: 1 })
  assert.ok(Math.min(...gpuLate.scales) < 1, 'thread: late frames the GPU made should lower the scale')
  console.log(`res-governor thread: a 28 ms lap every third frame moves nothing (counted as the GPU's: down to ${Math.min(...play({ frames: 1800, gpu: cheap, kind: 'none', thread, start: 1, config: { heldShare: Infinity, jointShare: Infinity } }).scales)})`)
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
  // (In time, not frames: its dwells are counted in frames of the mode's rate, and the way down is made of late ones.)
  const span = (from, to) => { let ms = 0; for (let i = from; i < to; i++) ms += paced.gaps[i]; return ms }
  const downMs = span(300, 300 + pacedDown), upMs = span(900 + found, 900 + pacedUp)
  assert.ok(found <= 480 && upMs <= downMs + 4000, `recover: on intervals, down in ${pacedDown} frames (${Math.round(downMs)} ms); room found ${found} frames after the load went, back ${pacedUp - found} after that (${Math.round(upMs)} ms)`)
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

// ── 16 to 21 (#941, the review of 2026-12-08): faults the cases above did not notice. ──────────────────────────────
// ── 16. A burst the partial clock cannot see does not hold 30 for good: the floor is asked again, on a timer. ───────
{
  // A tile-based GPU that fits 60 at scale 0.65 (5 ms + 25 ms x scale^2); for six seconds 12 ms more in passes the
  // clock does not time (a crash, a dense block). The floor cannot hold 60 through it, so the picture is given back at
  // 30. The clock never saw the cost come or go, and the climb fills the 33 ms, so no frame comes on time by itself:
  // only a visit to the floor finds that 60 can be had again.
  const storm = (i, s, shed) => ({ ms: 5 + 25 * s * s + (i >= 1200 && i < 1560 ? 12 : 0) - 0.3 * shed, scaled: 25 * s * s })
  const blind = (cost) => [cost.scaled * 0.6, 1]
  const a = play({ frames: 6000, gpu: storm, kind: 'partial', clock: blind, start: 0.8 })
  // (The visit that finds 60 keeps what it proved, every step shed; they come back one every 2.5 s while frames stay on time.)
  const held = firstAt(1200, 6000, (i) => a.paces[i] > B60 + 1), freed = firstAt(1560, 6000, (i) => a.paces[i] === 0 && a.gaps[i] <= B60 + 1), whole = firstAt(1560, 6000, (i) => a.paces[i] === 0 && a.gaps[i] <= B60 + 1 && a.sheds[i] === 0)
  assert.ok(Number.isFinite(held), 'burst: the floor cannot hold 60 through the burst, so the picture is given back')
  assert.ok(freed <= 700, `burst: 60 is back ${freed} frames after the burst (want <= 700: the visits come 10 s and then 20 s after the picture was given back)`)
  assert.ok(whole - freed <= 7 * 150 + 240, `burst: every step is back ${whole - freed} frames after that (want <= 1290: seven steps, one every 150 frames)`)
  assert.ok(shareOf(a.gaps, 3600, 6000, (g) => g <= B60 + 1) >= 0.97, `burst: ${shareOf(a.gaps, 3600, 6000, (g) => g <= B60 + 1).toFixed(3)} of the last 40 s at 60 (60 at scale 0.65 was there to be had)`)
  assert.ok(a.sheds[5999] === 0 && a.scales[5999] >= 0.6, `burst: and the picture is back where it was (scale ${a.scales[5999]}, ${a.sheds[5999]} shed)`)
  // A visit the world's arrival cuts short (shedding every step can be a shading pipeline's first draw, and the page
  // then says `arriving` for four seconds) is called off at once: the floor is no place to wait. It is asked again 10 s on.
  const m1 = (i, s, shed) => ({ ms: 12.8 + 30.8 * s * s - 0.3 * shed, scaled: 30.8 * s * s })
  const plain = play({ frames: 1500, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8 })
  const second = visitsOf(plain)[1]
  const cut = play({ frames: 1500, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, arriving: (i) => i >= second + 2 && i < second + 122 })
  const atFloor = cut.sheds.slice(second, second + 130).filter((n) => n === QUALITY_STEPS.length).length, again = visitsOf(cut, second + 3)[0] - second
  assert.ok(second > 0 && atFloor <= 4, `call-off: a visit cut short by the world arriving is at the floor for ${atFloor} frames (want <= 4; before it waited there until the arrival was over)`)
  assert.ok(cut.paces[second + 10] > B60 && cut.sheds[second + 10] === 0 && again >= 300 + 100, `call-off: the picture goes back as it was, and the floor is asked again ${again} frames on (10 s after the arrival)`)
  // Control: without the timed visit it runs at 30 for the rest of the session.
  const never = play({ frames: 6000, gpu: storm, kind: 'partial', clock: blind, start: 0.8, config: { visitHolds: [600, 1e9] } })
  assert.ok(shareOf(never.gaps, 3600, 6000, (g) => g <= B60 + 1) < 0.05, 'burst control: with no later visit the hold at 30 should never be let go')
  // What the clock does not time got cheaper, and the picture it has would fit the mode's frame. Under the lock no
  // frame comes at the mode's rate by itself, so it is the next visit that lets go: 10 s after the lock was taken.
  const base = play({ frames: 1200, gpu: (i, s, shed) => ({ ms: 12.8 + 30.8 * s * s - 0.3 * shed, scaled: 30.8 * s * s }), kind: 'partial', clock: () => [5, 1], start: 0.8 })
  const decided = base.paces.findIndex((p) => p > 0), eases = decided + 120
  const eased = play({ frames: eases + 600, gpu: (i, s, shed) => ({ ms: (12.8 + 30.8 * s * s - 0.3 * shed) * (i < eases ? 1 : 0.4), scaled: 30.8 * s * s }), kind: 'partial', clock: () => [5, 1], start: 0.8 })
  const let_go = firstAt(eases, eased.gaps.length, (i) => eased.locks[i] === 0 && eased.paces[i] === 0 && eased.gaps[i] <= B60 + 1)
  assert.ok(decided > 0 && visitsOf(eased, decided + 1).length === 1 && msOf(eased, decided, eases + let_go) <= 10_000 + 2500, `burst: a cost the clock cannot see going is found by the first visit, ${Math.round(msOf(eased, decided, eases + let_go))} ms after the lock was taken (want <= 12500)`)
  console.log(`res-governor burst: a 6 s burst the clock cannot see: given back at 30, 60 again ${freed} frames after it, every step back ${whole - freed} later (no later visit: ${shareOf(never.gaps, 3600, 6000, (g) => g <= B60 + 1)} of the last 40 s at 60); a cost the clock cannot see going: let go ${Math.round(msOf(eased, decided, eases + let_go))} ms after the lock`)
}

// ── 17. Late frames the thread had a hand in are not the GPU's: no descent, and no hold at 30. ──────────────────────
{
  // A cheap GPU (12 ms at scale 1) and thread work that rises to 11 ms a frame, one frame in four then missing its
  // refresh at present. 11 ms is under the 85% that makes an interval the thread's outright, so before this such a
  // frame counted as the GPU's in full: scale 1 to the floor with every step shed in five seconds, then 30 held.
  // From frame 4200 the GPU does get dear (26 ms at scale 1): that must still bring the picture down, to 60.
  const gpu = (i, s, shed) => (i < 4200 ? { ms: 6 + 6 * s * s, scaled: 6 * s * s } : { ms: 6 + 20 * s * s - 0.2 * shed, scaled: 20 * s * s })
  const thread = (i) => (i < 600 ? 5 : 11)
  const missing = (i, c, held) => Math.max(i >= 600 && i % 4 === 0 ? 2 : 1, Math.ceil(Math.max(c.ms, held) / B60 - 1e-9)) * B60
  for (const kind of ['partial', 'none']) {
    const a = play({ frames: 7200, gpu, kind, thread, interval: missing, start: 1 })
    assert.ok(Math.min(...a.scales.slice(0, 4200)) === 1 && Math.max(...a.sheds.slice(0, 4200)) === 0 && Math.max(...a.paces.slice(0, 4200)) === 0, `joint (${kind}): the picture moved for late frames the thread had a hand in (scale ${Math.min(...a.scales.slice(0, 4200))}, ${Math.max(...a.sheds.slice(0, 4200))} steps, fitted to ${Math.max(...a.paces.slice(0, 4200)).toFixed(1)} ms)`)
    assert.ok(a.scales[7199] <= 0.75 && a.scales[7199] >= 0.6 && a.sheds[7199] === 0 && a.paces[7199] === 0, `joint (${kind}): a GPU that then gets dear still brings the picture down to what fits 60 (scale ${a.scales[7199]}, ${a.sheds[7199]} shed, fitted to ${a.paces[7199].toFixed(1)})`)
    assert.ok(shareOf(a.gaps, 5400, 7200, (g) => g > B60 + 1) <= 0.26, `joint (${kind}): ${shareOf(a.gaps, 5400, 7200, (g) => g > B60 + 1)} of frames late at the end (the thread's one in four, no more)`)
  }
  // Control: counted in full, they take the picture to the floor.
  const blamed = play({ frames: 4200, gpu, kind: 'partial', thread, interval: missing, start: 1, config: { jointShare: Infinity } })
  assert.ok(Math.min(...blamed.scales) === 0.5, 'joint control: counted in full, the thread\'s late frames should take the picture down')
  // A busy thread (10 ms) does not hide a GPU that is truly over: every frame late, the picture comes down.
  const over = play({ frames: 1200, gpu: (_i, s) => ({ ms: 6 + 26 * s * s, scaled: 26 * s * s }), kind: 'none', thread: () => 10, start: 1 })
  assert.ok(over.scales[1199] <= 0.65 && shareOf(over.gaps, 600, 1200, (g) => g > B60 + 1) <= 0.05, `joint: a GPU truly over with a busy thread still comes down (scale ${over.scales[1199]})`)
  // At the floor, late frames the thread had a hand in say nothing of the GPU's floor: the frame stays the mode's.
  // (Every frame late above scale 0.6; at the floor three in five, for the thread's sake.) Before, this was 30 for good.
  const mixed = play({ frames: 3600, gpu: (_i, s) => ({ ms: 6 + 30 * s * s, scaled: 30 * s * s }), kind: 'partial', thread: () => 10, interval: (i, c, held) => Math.max(i % 5 < 3 ? 2 : 1, Math.ceil(Math.max(c.ms, held) / B60 - 1e-9)) * B60, start: 1 })
  assert.ok(mixed.g.given && Math.max(...mixed.paces) === 0, `joint: the floor's late frames were the thread's too, so the frame stays the mode's (fitted to ${Math.max(...mixed.paces).toFixed(1)} ms)`)
  assert.ok(Math.max(...mixed.scales.slice(1800)) <= 0.6 + 1e-9 && mixed.sheds[3599] === 0, `joint: and the picture never fills a longer frame (scale up to ${Math.max(...mixed.scales.slice(1800))})`)
  console.log(`res-governor joint: 11 ms of thread and one frame in four late moves nothing (counted in full: down to ${Math.min(...blamed.scales)}); a GPU truly over still comes down to ${over.scales[1199]}`)
}

// ── 18. A whole cost: the hold at 30 is let go when the floor fits, whatever shrinks with the pixels; a tier change
//       asks afresh; readings that stop do not freeze the picture. ─────────────────────────────────────────────────────
{
  // The march is a quarter of what shrinks with the pixels (10 of 40 ms at scale 1), 14 ms does not shrink. No picture
  // fits 60 (20.5 ms at the floor with every step shed). Then the scene gets 40% cheaper: 12.3 ms at the floor, under
  // the aim. The model, taught at scale 0.9, carried the other 30 x 0.81 ms to the floor as fixed and never let go.
  const split = (i, s, shed) => { const l = i < 2400 ? 1 : 0.6; return { ms: (14 + 40 * s * s - 0.5 * shed) * l, scaled: 10 * s * s * l } }
  const a = play({ frames: 5400, gpu: split, start: 1 })
  assert.ok(a.paces[2399] > B60 + 1 && a.g.paceMs === 0, `floor's reading: held at 30 while no picture fits, let go when the floor does (fitted to ${a.g.paceMs.toFixed(1)} ms at the end)`)
  assert.ok(shareOf(a.gaps, 3900, 5400, (g) => g <= B60 + 1) >= 0.97, `floor's reading: ${shareOf(a.gaps, 3900, 5400, (g) => g <= B60 + 1).toFixed(3)} of the last 25 s at 60`)
  // (The same with the visits off: the model alone, with what it has fitted of the split.)
  const model = play({ frames: 5400, gpu: split, start: 1, config: { visitHolds: [1e9] } })
  // A tier change (another floor) asks afresh.
  const g = createGovernor(RANGE)
  for (let i = 0; i < 1500; i++) { if (i % 3) g.sample(g.scale, 40 * g.scale * g.scale, 0, 14 + 40 * g.scale * g.scale - 0.5 * g.shed); g.frame({ budgetMs: B60, intervalMs: 2 * B60, workCpuMs: 3, refreshMs: B60 }) }
  assert.ok(g.paceMs > B60 && g.given, 'tier: held at the floor\'s frame')
  g.setRange({ ...RANGE })
  assert.ok(g.paceMs > B60, 'tier: the same range again changes nothing')
  g.setRange({ ...RANGE, min: 0.35 })
  assert.ok(g.paceMs === 0 && !g.given, `tier: a new floor lets the hold go (fitted to ${g.paceMs})`)
  // Readings only for frames that take over 70% of the refresh (a GPU that answers the frame clock before the next
  // frame leaves the stamps none: frame-loop.ts now keeps them two frames in three, and this is the governor's own
  // guard). Ten dear seconds, then cheap: the model's last word was "dear", and the scale stayed at the floor for good.
  const load = (i, s, shed) => { const k = i >= 600 && i < 1200 ? 40 : 12; return { ms: 4 + k * s * s - 0.3 * shed, scaled: k * s * s } }
  const starved = play({ frames: 2700, gpu: load, start: 1, reads: (_i, cost) => cost.ms > B60 * 0.7 })
  assert.ok(starved.scales[1199] === 0.5 && starved.scales[2699] >= 0.8, `stale: with no reading of a cheap frame the picture still comes back (scale ${starved.scales[2699]} 25 s after the load went)`)
  const frozen = play({ frames: 2700, gpu: load, start: 1, reads: (_i, cost) => cost.ms > B60 * 0.7, config: { staleFrames: Infinity } })
  assert.ok(frozen.scales[2699] === 0.5, 'stale control: a model with no readings should hold the floor for good')
  console.log(`res-governor floor's reading: let go ${firstAt(2400, 5400, (i) => a.paces[i] === 0 && a.sheds[i] < 7)} frames after the floor fits (the model alone, split fitted at ${(model.g.grow ?? 1).toFixed(2)}: fitted to ${model.g.paceMs.toFixed(1)} ms at the end); a new floor asks afresh; readings stopped: back at ${starved.scales[2699]} (held: ${frozen.scales[2699]})`)
}

// ── 19. The scale does not hunt when the march is a small share of what shrinks with the pixels. ───────────────────
{
  // 24 ms at scale 1 shrinks with the pixels, of which the march is a quarter or a fifth; 3.5 ms does not. Readings
  // jitter by 10 or 20% and the scene wanders by 10% over ten seconds. The model took all but the march as fixed, so
  // it wanted a fifth of the scale gone for a tenth of the cost, and all of it back a moment later.
  let most = 0, jumps = 0, worst = 0
  for (const ratio of [3, 4]) for (const jit of [0.1, 0.2]) {
    const m = 24 / (1 + ratio)
    const gpu = (i, s, shed) => { const j = 1 + jit * noise(i) + 0.1 * Math.sin(i / 90); return { ms: (3.5 + 24 * s * s) * j - 0.3 * shed, scaled: m * s * s * j } }
    const a = play({ frames: 3600, gpu, start: 1 })
    let big = 0
    for (let i = 601; i < 3600; i++) if (Math.abs(a.scales[i] - a.scales[i - 1]) >= 0.1 - 1e-9) big++
    most = Math.max(most, changesIn(a.scales, 600, 3600)); jumps = Math.max(jumps, big)
    worst = Math.max(worst, shareOf(a.gaps, 600, 3600, (g) => g > B60 + 1))
    assert.ok(a.g.grow > 1.5, `hunt (${ratio}, ${jit}): the split is fitted (what shrinks is ${(a.g.grow ?? 1).toFixed(2)} times the march; truly ${1 + ratio})`)
  }
  assert.ok(most <= 20, `hunt: ${most} changes of scale in 50 s (want <= 20; it was 44 to 73)`)
  assert.ok(jumps <= 3, `hunt: ${jumps} jumps of 0.1 or more (want <= 3; it was 8 to 42)`)
  assert.ok(worst <= 0.02, `hunt: ${worst} of frames late`)
  // Control: the march alone taken to shrink, and a drop for any excess over the aim.
  const gpu = (i, s, shed) => { const j = 1 + 0.1 * noise(i) + 0.1 * Math.sin(i / 90); return { ms: (3.5 + 24 * s * s) * j - 0.3 * shed, scaled: 4.8 * s * s * j } }
  const hunting = play({ frames: 3600, gpu, start: 1, config: { fitWeight: 0, dropBand: 0 } })
  assert.ok(changesIn(hunting.scales, 600, 3600) > 40, `hunt control: with no fit and no band it should hunt (${changesIn(hunting.scales, 600, 3600)} changes)`)
  console.log(`res-governor hunt: the march a quarter to a fifth of what shrinks: at most ${most} changes in 50 s, ${jumps} jumps of 0.1 or more (no fit, no band: ${changesIn(hunting.scales, 600, 3600)} changes)`)
}

// ── 20. Without a clock (the play gate's phone profile on an M1 Pro): steps go slowly, and a raise is kept only where
//       the frames stay on time. ────────────────────────────────────────────────────────────────────────────────────
{
  // Measured 2026-12-08: the tier is `phone`, so there is no clock; the GPU is near the frame at the floor; the quality
  // steps save nothing there (each within 0.4 ms of nothing). 13.5 ms at scale 0.5, 15.7 at 0.6, 17 at 0.65, 8% of
  // jitter, a 12% wander and a dear stretch in the chase. Five seconds of loading, then 30 s.
  const LOAD = 300
  const phone = (i, s, shed) => {
    if (i < LOAD) return { ms: 40, scaled: 20 }
    const t = i - LOAD, j = (1 + 0.08 * noise(i)) * (1 + 0.12 * Math.sin(t / 200)) * (t > 900 && t < 1400 ? 1.18 : 1)
    return { ms: (8.5 + 20 * s * s - 0.05 * shed) * j, scaled: 20 * s * s * j }
  }
  const PHONE = { min: 0.5, max: 0.75, quality: 0.67, driveMin: 0.5 }
  const tally = (a) => {
    let ms = 0, frames = 0, end = LOAD, pumps = 0, moves = 0
    for (let i = LOAD; i < a.gaps.length && ms < 30000; i++) { ms += a.gaps[i]; frames++; end = i }
    for (let i = LOAD + 1; i <= end; i++) if (a.sheds[i] !== a.sheds[i - 1]) moves++
    // (Windows of 5 s, after the first 5, in which the steps shed moved by more than 2.)
    for (let i = LOAD + 300; i + 300 <= end; i += 30) { let lo = 9, hi = 0; for (let j = i; j < i + 300; j++) { lo = Math.min(lo, a.sheds[j]); hi = Math.max(hi, a.sheds[j]) } if (hi - lo > 2) pumps++ }
    return { frames, pumps, moves }
  }
  const a = play({ frames: LOAD + 2400, gpu: phone, kind: 'none', thread: (i) => 5 + 3 * (0.5 + 0.5 * noise(i * 3 + 1)), range: PHONE, arriving: (i) => i < LOAD })
  const t = tally(a)
  assert.equal(t.pumps, 0, `phone: ${t.pumps} windows of 5 s with the steps moving by more than 2`)
  assert.ok(t.moves <= 4, `phone: ${t.moves} step moves in 30 s`)
  // (Main's governor, glued to the floor it reached while loading, draws 1737 frames of this run.)
  assert.ok(t.frames >= 1700, `phone: ${t.frames} frames in 30 s (want >= 1700: within 2% of main's 1737)`)
  assert.ok(a.g.paceMs === 0 && !a.g.given, 'phone: no clock, so the picture is never fitted to a longer frame')
  // Control: steps a few frames apart, a raise kept until a quarter of the frames are late, and any drop taken for a
  // load that grew (so the next probe comes at once): the picture pumps and the frames are fewer.
  const pumped = tally(play({ frames: LOAD + 2400, gpu: phone, kind: 'none', thread: (i) => 5 + 3 * (0.5 + 0.5 * noise(i * 3 + 1)), range: PHONE, arriving: (i) => i < LOAD, config: { stepHold: 0, probeShare: 1, descendHold: 20, dropHolds: [0] } }))
  assert.ok(pumped.pumps > 0 && pumped.moves > t.moves, `phone control: with quick steps and lenient probes it should pump (${pumped.frames} frames, ${pumped.moves} step moves)`)
  // A phone that cannot fit at its floor keeps main's floor: every step shed, and no frame given up (nothing says when
  // the cost changes, and a held lower rate is not this governor's to choose).
  const stuck = play({ frames: 3600, gpu: (_i, s, shed) => ({ ms: 12.8 + 30.8 * s * s - 0.3 * shed, scaled: 30.8 * s * s }), kind: 'none', range: PHONE })
  assert.ok(stuck.scales[3599] === 0.5 && stuck.sheds[3599] === QUALITY_STEPS.length && Math.max(...stuck.paces) === 0 && !stuck.g.given, `phone: over at the floor it stays there with every step shed (scale ${stuck.scales[3599]}, ${stuck.sheds[3599]} shed, fitted to ${Math.max(...stuck.paces)})`)
  const shedAt = []
  for (let i = 1; i < 3600; i++) if (stuck.sheds[i] > stuck.sheds[i - 1]) shedAt.push(i)
  assert.ok(shedAt.every((at, n) => n === 0 || at - shedAt[n - 1] >= 70), `phone: steps shed ${shedAt.map((at, n) => (n ? at - shedAt[n - 1] : 0)).slice(1).join(', ')} frames apart (want >= 70 late frames: 2.5 s)`)
  // A step given back that makes the frames late is shed again at once (the floor fits only with two steps shed).
  const needs = play({ frames: 3600, gpu: (_i, s, shed) => ({ ms: 19 + 0 * s - 1.5 * Math.min(shed, 2), scaled: 5 }), kind: 'none', range: PHONE })
  const first = needs.sheds.findIndex((n) => n >= 2)
  let run = 0, longest = 0, probes = 0
  for (let i = first; i < 3600; i++) { if (needs.sheds[i] < 2) { run++; longest = Math.max(longest, run) } else { if (run > 0) probes++; run = 0 } }
  assert.ok(first > 0 && probes >= 1 && longest <= 20, `phone: a step given back that the frames do not bear is shed again in ${longest} frames (want <= 20; ${probes} such probes)`)
  console.log(`res-governor phone: ${t.frames} frames in 30 s, ${t.moves} step moves, no pump (quick steps, lenient probes: ${pumped.frames} frames, ${pumped.moves} moves, ${pumped.pumps} pumping windows); over at the floor: stays; a step that fails is shed again in ${longest} frames`)
}

// ── 21. Given back at the floor's frame, the picture may have only the late frames the floor had. ───────────────────
{
  // The M1 Pro's cost with a quarter of jitter: at the floor nothing is later than 33 ms; at scale 0.8 nearly half the
  // frames take a third refresh. The picture stops where 5% of them do.
  const noisy = (i, s, shed) => { const j = 1 + 0.25 * noise(i); return { ms: (12.8 + 30.8 * s * s - 0.3 * shed) * j, scaled: 30.8 * s * s * j } }
  const a = play({ frames: 5400, gpu: noisy, kind: 'partial', seen: () => 0.25, start: 0.8 })
  const slow = shareOf(a.gaps, 2700, 5400, (g) => g > 2 * B60 + 1)
  assert.ok(a.g.paceMs > B60 && slow <= 0.1, `tolerance: ${slow.toFixed(3)} of frames slower than the floor's 30 (want <= 0.1)`)
  const lax = play({ frames: 5400, gpu: noisy, kind: 'partial', seen: () => 0.25, start: 0.8, config: { paceTolerance: 0.85, missShare: Infinity } })
  assert.ok(shareOf(lax.gaps, 2700, 5400, (g) => g > 2 * B60 + 1) > slow * 2 + 0.05, `tolerance control: with no limit the picture should climb into a slower frame (${shareOf(lax.gaps, 2700, 5400, (g) => g > 2 * B60 + 1).toFixed(3)})`)
  console.log(`res-governor tolerance: given back at 30, ${slow.toFixed(3)} of frames slower (no limit: ${shareOf(lax.gaps, 2700, 5400, (g) => g > 2 * B60 + 1).toFixed(3)})`)
}

// ── 22 to 27 (#941, even frames): where the mode's rate cannot be held, the pacer is asked for the next whole fraction
//       of the refresh that can be, and frames come evenly at it. Each of these fails on a governor without `lockMs`. ──
/**
 * A GPU near the frame at any picture: `p` of its frames are 6 ms dearer, in passes the clock does not time, so that
 * share is late at the floor (12 ms there, 22.5 at full scale). `p(i)` may change through the play.
 */
const near = (p) => (i, s, shed) => ({ ms: 12 + 14 * (s * s - 0.25) - 0.1 * shed + (chance(i) < (typeof p === 'function' ? p(i) : p) ? 6 : 0), scaled: 14 * s * s })
/** A deterministic number in [0, 1) for frame `i`, evenly spread (`noise` is not over whole steps). */
const chance = (i) => { let x = (i + 0x9e3779b9) | 0; x = Math.imul(x ^ (x >>> 16), 0x85ebca6b); x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35); return ((x ^ (x >>> 16)) >>> 0) / 4294967296 }
/**
 * Intervals as a browser's swap chain gives them (`play`'s `interval`): the GPU draws one frame after another, the
 * page begins the next a refresh (or the pacer's lock) after it began the last, and a frame is shown on the first
 * refresh after it is done. A 25 ms frame then comes at 40 a second, in gaps of one and two refreshes by turns, as the
 * MacBook's did; `play`'s own rule (each frame alone, rounded up) would call that an even 30.
 */
const swapChain = (refresh = B60) => {
  let began = -refresh, done = 0, shown = 0
  return (_i, cost, held, lock = 0) => {
    const step = Math.max(refresh, lock)
    began = Math.max(done, began + step)
    done = began + Math.max(cost.ms, held)
    const at = Math.max(shown + step, Math.ceil(done / refresh - 1e-9) * refresh)
    const gap = at - shown
    shown = at
    return gap
  }
}
const lockedAt = (a, from = 0) => { for (let i = from; i < a.locks.length; i++) if (a.locks[i] > 0) return i; return -1 }
assert.equal(typeof createGovernor(RANGE).lockMs, 'number', 'lock: the governor says what it asks of the pacer (`lockMs`)')

// ── 22. The M1 Pro at Medium (no picture reaches 60): locked to 30 within 3 s, kept 10 s, let go only by a visit. ───
{
  // 16 ms + 32 ms x scale^2 with two fifths of jitter: 14 to 34 ms at the floor, 24 on average, so unlocked it draws 40
  // a second in frames of one and two refreshes, mixed (the owner's judder of 2026-12-08 on the ultrawide window at
  // Medium: 292 gaps of one refresh, 726 of two).
  const m1 = (i, s, shed) => { const j = 0.6 + 0.8 * chance(i); return { ms: (16 + 32 * s * s - 0.3 * shed) * j, scaled: 32 * s * s * j } }
  const a = play({ frames: 2400, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, interval: swapChain() })
  const taken = lockedAt(a), takenMs = msOf(a, 0, taken)
  assert.ok(taken > 0 && Math.abs(a.locks[taken] - 2 * B60) < 0.01, `lock: the pacer is asked for 30 (two refreshes), got ${a.locks[taken]?.toFixed(1)} ms`)
  assert.ok(takenMs <= 3000, `lock: taken ${Math.round(takenMs)} ms after the frames first came late (want <= 3000)`)
  // Kept at least a visit's first hold; the visit lets it go for as long as it takes to find the floor late, and takes it again.
  const letGo = firstAt(taken, 2400, (i) => a.locks[i] === 0), back = firstAt(taken + letGo, 2400, (i) => a.locks[i] > 0)
  const keptMs = msOf(a, taken, taken + letGo), visitMs = msOf(a, taken + letGo, taken + letGo + back)
  assert.ok(keptMs >= 10_000 - 50 && keptMs <= 10_600, `lock: kept ${Math.round(keptMs)} ms before the floor is asked again (want 10 s)`)
  assert.ok(a.sheds[taken + letGo] === QUALITY_STEPS.length && visitMs <= 600, `lock: the visit that finds the floor late lets go for ${Math.round(visitMs)} ms (want <= 600)`)
  const second = firstAt(taken + letGo + back, 2400, (i) => a.locks[i] === 0)
  assert.ok(msOf(a, taken + letGo + back, taken + letGo + back + second) >= 20_000 - 50, 'lock: and the next visit is 20 s on')
  // The gate's 30 s: the rate changes once (60 to 30), and one visit interrupts it.
  const end = firstAt(0, 2400, (i) => msOf(a, 0, i) >= 30_000)
  let changes = 0
  for (let i = 1; i < end; i++) if (a.locks[i] !== a.locks[i - 1]) changes++
  assert.equal(changes, 3, `lock: in 30 s the lock is taken once and one visit lets go and takes it again (${changes} changes)`)
  const settled = firstAt(0, 2400, (i) => msOf(a, 0, i) >= 3000)
  assert.ok(evenOf(a, settled, end) >= 0.95, `lock: ${evenOf(a, settled, end).toFixed(3)} of gaps even after the first 3 s (want >= 0.95)`)
  assert.ok(a.sheds[end - 1] === 0 && Math.max(...a.scales.slice(taken, end)) >= 0.55, `lock: the picture is given back under it (${a.sheds[end - 1]} steps shed, scale up to ${Math.max(...a.scales.slice(taken, end))})`)
  // Control: the same governor with a pacer that is never asked draws the judder it was built to end.
  const unasked = play({ frames: 2400, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, pacer: false, interval: swapChain() })
  assert.ok(evenOf(unasked, settled, end) < 0.9, `lock control: with the pacer not asked the frames should be mixed (${evenOf(unasked, settled, end).toFixed(3)} even)`)
  console.log(`res-governor lock: 60 that cannot be held: 30 asked of the pacer after ${Math.round(takenMs)} ms, kept ${Math.round(keptMs)} ms, a visit lets go for ${Math.round(visitMs)} ms; ${evenOf(a, settled, end).toFixed(3)} of gaps even after 3 s (pacer not asked: ${evenOf(unasked, settled, end).toFixed(3)})`)
}

// ── 23. Between one frame in ten and one in four late at the floor (the MacBook's first visit: 45 to 55 a second for
//       14 s, the governor content under its 25%): the slow average says the rate is not held, and the lock is taken. ──
{
  const at = (p, start, config = {}) => { const a = play({ frames: 3600, gpu: near(p), kind: 'partial', seen: () => 0.25, start, slowest: 2 * B60, config }); const taken = lockedAt(a); return { a, taken, ms: taken < 0 ? Infinity : msOf(a, 0, taken) } }
  // One frame in three late (its first three seconds: 39 to 45 frames in each): locked within 3 s, from near the floor.
  const third = at(0.33, 0.55)
  assert.ok(third.ms <= 3000, `judder: one frame in three late, locked after ${Math.round(third.ms)} ms (want <= 3000)`)
  // One in six (the seconds after: 50 to 55 frames): the evidence takes longer to gather, and from scale 0.8 the way
  // down comes first, a tenth at a time (a picture between may hold the rate, and is not passed over).
  const sixth = at(0.17, 0.55), far = at(0.17, 0.8)
  assert.ok(sixth.ms <= 6000 && far.ms <= 10_000, `judder: one frame in six late, locked after ${Math.round(sixth.ms)} ms (want <= 6000), from scale 0.8 after ${Math.round(far.ms)} (want <= 10000)`)
  const settled = firstAt(0, 3600, (i) => msOf(third.a, 0, i) >= 3000), end = firstAt(0, 3600, (i) => msOf(third.a, 0, i) >= 30_000)
  assert.ok(evenOf(third.a, settled, end) >= 0.95, `judder: ${evenOf(third.a, settled, end).toFixed(3)} of gaps even after the first 3 s (want >= 0.95)`)
  // Control: with `lateShare` alone (25% on the quick average) it stays at 60 with one frame in six late, for good.
  const content = at(0.17, 0.55, { missShare: Infinity })
  assert.ok(content.taken < 0 && evenOf(content.a, 180, 3600) < 0.9, `judder control: without the slow average it should sit under the quick one's 25% (${content.taken < 0 ? 'no lock' : 'locked'}, ${evenOf(content.a, 180, 3600).toFixed(3)} even)`)
  // One frame in thirty late is a rate that is held: no lock in two minutes, and the picture is not brought down for it.
  const fine = play({ frames: 7200, gpu: near(0.03), kind: 'partial', seen: () => 0.25, start: 0.67, slowest: 2 * B60 })
  assert.ok(lockedAt(fine) < 0 && fine.g.visits === 0 && Math.min(...fine.scales) >= 0.6, `judder: one frame in thirty late takes no lock (lowest scale ${Math.min(...fine.scales)}, ${fine.g.visits} visits)`)
  console.log(`res-governor judder: late at the floor one frame in three: 30 asked after ${Math.round(third.ms)} ms; one in six: ${Math.round(sixth.ms)} ms (from scale 0.8: ${Math.round(far.ms)}; quick average alone: never, ${evenOf(content.a, 180, 3600).toFixed(3)} even); one in thirty: no lock`)
}

// ── 24. Late frames the thread made take no lock: a crash's slow frames, and a floor late for the thread's sake. ────
{
  // A machine that holds 60 (10 ms at the floor), and a crash: for two seconds the thread works 30 to 60 ms a frame.
  const holds = (_i, s, shed) => ({ ms: 6 + 16 * s * s - 0.2 * shed, scaled: 16 * s * s })
  const crash = (i) => (i >= 600 && i < 660 ? 30 + 30 * ((noise(i) + 1) / 2) : 3)
  for (const kind of ['whole', 'partial']) {
    const a = play({ frames: 1800, gpu: holds, kind, seen: () => (kind === 'whole' ? 1 : 0.25), thread: crash, start: 0.67, slowest: 2 * B60 })
    assert.ok(lockedAt(a) < 0 && a.g.lockChanges === 0 && a.g.paceMs === 0, `thread (${kind}): a crash's slow frames take no lock (${a.g.lockChanges} changes)`)
    assert.ok(Math.min(...a.scales) >= 0.6, `thread (${kind}): and do not bring the picture down (lowest scale ${Math.min(...a.scales)})`)
  }
  // At the floor three frames in five late with 10 ms of the thread in each (case 17's): given back, at the mode's frame.
  const mixed = play({ frames: 3600, gpu: (_i, s) => ({ ms: 6 + 30 * s * s, scaled: 30 * s * s }), kind: 'partial', thread: () => 10, interval: (i, c, held) => Math.max(i % 5 < 3 ? 2 : 1, Math.ceil(Math.max(c.ms, held) / B60 - 1e-9)) * B60, start: 1, slowest: 2 * B60 })
  assert.ok(mixed.g.given && Math.max(...mixed.locks) === 0, `thread: a floor late for the thread's sake is not locked (asked for ${Math.max(...mixed.locks).toFixed(1)} ms)`)
  console.log('res-governor thread\'s late frames: no lock for a crash (whole cost and partial clock), none for a floor the thread makes late')
}

// ── 25. A whole cost: the lock is the model's, and a visit reads the floor's passes without letting it go. ──────────
{
  // Case 18's machine: no picture fits 60 until the scene gets 40% cheaper at frame 2400.
  const split = (i, s, shed) => { const l = i < 2400 ? 1 : 0.6; return { ms: (14 + 40 * s * s - 0.5 * shed) * l, scaled: 10 * s * s * l } }
  const a = play({ frames: 5400, gpu: split, start: 1, slowest: 2 * B60 })
  const taken = lockedAt(a), freed = firstAt(taken, 5400, (i) => a.locks[i] === 0)
  assert.ok(taken > 0 && Math.abs(a.locks[taken] - 2 * B60) < 0.01, 'whole lock: the model\'s frame is asked of the pacer')
  const visits = visitsOf(a, taken).filter((at) => at < taken + freed)
  assert.ok(visits.length >= 2 && a.g.lockChanges === 2, `whole lock: ${visits.length} visits before the floor fits, and the lock changed ${a.g.lockChanges} times (taken, let go)`)
  assert.equal(shareOf(a.gaps, taken, taken + freed, (g) => Math.abs(g - 2 * B60) > 1), 0, 'whole lock: every frame under it is two refreshes long, through the visits too')
  assert.ok(taken + freed > 2400 && shareOf(a.gaps, 3900, 5400, (g) => g <= B60 + 1) >= 0.97, 'whole lock: let go when the passes read at the floor fit, and 60 holds')
  console.log(`res-governor whole lock: asked of the pacer for ${freed} frames, ${visits.length} visits under it, let go ${taken + freed - 2400} frames after the floor fits`)
}

// ── 26. A floor that wavers: a lock taken again soon after a release starts from the next, longer hold. ─────────────
{
  // The worst floor for flapping: on time whenever it is asked (through every visit, and for 3 s after one lets the
  // lock go), one frame in three late the rest of the time. Every visit finds the mode's frame, and every release fails.
  const waverRun = (config = {}) => {
    const g = createGovernor(RANGE, config)
    g.pin(0.55); g.unpin()
    const drawn = [], releasedAt = []
    let was = false, ms = 0, calmUntil = 0
    for (let i = 0; ms < 180_000 && i < 12_000; i++) {
      const s = g.scale, asked = g.given && g.lockMs === 0 && g.shed === QUALITY_STEPS.length
      const cost = near(asked || ms < calmUntil ? 0 : 0.33)(i, s, g.shed)
      drawn.push({ s, cost })
      if (i >= 2 && i % 3 === 0) { const d = drawn[i - 2]; g.sample(d.s, d.cost.scaled * 0.25, (d.cost.ms - d.cost.scaled) * 0.25) }
      const gap = Math.max(Math.ceil(Math.max(B60, g.lockMs ?? 0) / B60 - 1e-9), Math.ceil(cost.ms / B60 - 1e-9)) * B60
      g.frame({ budgetMs: B60, intervalMs: gap, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: B60, slowestMs: 2 * B60 })
      ms += gap
      // (A release: a visit found the mode's frame, and the picture is no longer given back.)
      if (was && !g.given) { releasedAt.push(ms); calmUntil = ms + 3000 }
      was = g.given
    }
    return { g, releasedAt }
  }
  const a = waverRun(), flat = waverRun({ visitHolds: [600] })
  const apart = a.releasedAt.slice(1).map((at, n) => Math.round((at - a.releasedAt[n]) / 1000))
  assert.ok(a.releasedAt.length >= 3 && a.releasedAt.length <= 4, `waver: ${a.releasedAt.length} releases in 3 minutes (want 3 or 4: after 10 s, then 20, 40, 80 more)`)
  assert.ok(apart.every((gap, n) => n === 0 || gap >= apart[n - 1] * 1.5), `waver: each lock is held longer than the last (releases ${apart.join(', ')} s apart)`)
  assert.ok(flat.releasedAt.length >= a.releasedAt.length * 2, `waver control: with every hold 10 s it should let go far more often (${flat.releasedAt.length})`)
  console.log(`res-governor waver: a floor on time only when asked: ${a.releasedAt.length} releases in 3 minutes, ${apart.join(', ')} s apart (every hold 10 s: ${flat.releasedAt.length})`)
}

// ── 27. The whole fractions, by display: the next one that can be held, and never under Quality's lock. ─────────────
{
  // [Hz, the mode's refreshes a frame, Quality's, a floor of this many ms -> refreshes asked for]
  const DISPLAYS = [
    [60, 1, 2, [[20, 2], [40, 2]]],
    [120, 2, 4, [[20, 3], [27, 4], [45, 4]]],
    [144, 2, 4, [[16, 3], [24, 4], [45, 4]]],
    [165, 3, 5, [[22, 4], [27, 5], [45, 5]]],
  ]
  const said = []
  for (const [hz, own, quality, floors] of DISPLAYS) {
    const refresh = 1000 / hz
    for (const [ms, want] of floors) {
      const a = play({ frames: 1500, gpu: (_i, s, shed) => ({ ms: ms + 30 * (s * s - 0.25) - 0.05 * shed, scaled: 30 * s * s }), kind: 'partial', seen: () => 0.25, start: 0.6, refresh, budget: own * refresh, slowest: quality * refresh })
      const asked = Math.round(a.g.lockMs / refresh)
      assert.equal(asked, want, `fractions: ${hz} Hz, a ${ms} ms floor under the mode's ${Math.round(hz / own * 10) / 10} fps: ${asked} refreshes a frame asked for (want ${want}: ${Math.round(hz / want * 100) / 100} fps)`)
      assert.ok(Math.max(...a.locks) <= quality * refresh + 0.01, `fractions: ${hz} Hz: never a longer frame than Quality's lock (${Math.max(...a.locks).toFixed(1)} ms)`)
      said.push(`${hz} Hz ${ms} ms: ${Math.round(hz / asked * 100) / 100}`)
    }
  }
  // The second rung: locked at 41.25 on 165 Hz, the scene gets dearer than that frame at the floor: 33 next, and no further.
  const refresh = 1000 / 165
  const dearer = play({ frames: 6000, gpu: (i, s, shed) => ({ ms: (i < 1500 ? 22 : 27) + 30 * (s * s - 0.25) - 0.05 * shed, scaled: 30 * s * s }), kind: 'partial', seen: () => 0.25, start: 0.6, refresh, budget: 3 * refresh, slowest: 5 * refresh })
  assert.ok(Math.round(dearer.locks[1400] / refresh) === 4 && Math.round(dearer.g.lockMs / refresh) === 5, `fractions: 165 Hz, 55 to 41.25 to 33 as the floor gets dearer (${Math.round(dearer.locks[1400] / refresh)} then ${Math.round(dearer.g.lockMs / refresh)} refreshes)`)
  console.log(`res-governor fractions (fps asked of the pacer): ${said.join(' · ')}; 165 Hz as the floor gets dearer: 55, 41.25, 33`)
}

// ── 28. A first visit the world's arrival cuts short is made again a step's wait on, not 10 s of late frames on. ───
{
  const m1 = (i, s, shed) => ({ ms: 12.8 + 30.8 * s * s - 0.3 * shed, scaled: 30.8 * s * s })
  const plain = play({ frames: 600, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60 })
  const first = visitsOf(plain)[0]
  const cut = play({ frames: 900, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, arriving: (i) => i >= first + 2 && i < first + 62 })
  const again = visitsOf(cut, first + 3)[0] - (first + 62), taken = lockedAt(cut)
  assert.ok(again >= 0 && again <= 90, `cut visit: asked again ${again} frames after the arrival (want <= 90: 150 frames of the mode's rate, each interval two)`)
  assert.ok(taken > 0 && msOf(cut, first + 62, taken) <= 3500, `cut visit: locked ${Math.round(msOf(cut, first + 62, taken))} ms after the arrival (want <= 3500; with 10 s to wait it shed a step every 2.5 s meanwhile)`)
  console.log(`res-governor cut visit: asked again ${again} frames after the arrival, locked ${Math.round(msOf(cut, first + 62, taken))} ms after it`)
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
    // One wild stamp read far ahead (or the GPU's clock begun again) must not make every later frame unreadable: after
    // eight frames whose stamps are all older than the mark, the mark is let go.
    const read3 = []
    const cost3 = createFrameCost({ device, isLost: () => false, faults: [], onCost: (scale, sumMs) => read3.push(sumMs), onOff: () => {} })
    const one = async (from) => {
      cost3.begin(false)
      const e = device.createCommandEncoder(); e.beginRenderPass(d1)
      stamps.set(begun.at(-1).querySet, [from, from + ms(2)])
      cost3.resolve(e, 1); cost3.submitted()
      await settle()
    }
    await one(at + ms(1000))
    await one(at + ms(1e9))
    assert.equal(read3.length, 2, 'frame cost: the wild stamp is read as a frame')
    for (let i = 0; i < 12; i++) await one(at + ms(2000 + i * 20))
    assert.ok(read3.length >= 5 && read3.at(-1) === 2, `frame cost: frames are read again after a wild stamp (${read3.length - 2} of the 12 after it; before, none ever)`)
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

if (failures.length) { console.log(`res-governor: ${failures.length} assertions fail`); for (const line of failures) console.log(`  ${line}`); process.exit(1) }
console.log('res-governor: PASS')
