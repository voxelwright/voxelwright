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

console.log('res-governor: PASS')
