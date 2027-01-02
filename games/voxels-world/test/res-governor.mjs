// The dynamic resolution governor (page/res-governor.ts, #704) on synthetic frame-time traces.
// A simulated GPU costs `fixed + K(t) * scale^2` ms a frame; the clock's readings arrive two frames late on every third
// frame, tagged with the scale their frame was drawn at, as main.ts's clock gives them. Each case also runs with the
// mechanism it covers turned off and asserts that run fails, so the case holds that mechanism and not luck.
// Cases 17 and 21 to 30 (#941) are the governor's lock on the pacer: `play` then draws no sooner than `lockMs`, as the page's
// pacer does, and `swapChain` gives the intervals a browser's swap chain does where one frame alone does not say.
//   node test/res-governor.mjs --replay <file.feed.json>   a real machine's play (the play gate keeps the governor's
//                                                          feed beside its --json) through this governor, said by the second
import strict from 'node:assert/strict'
import { createGovernor, createGovernorFeed, GOVERNOR_DEFAULTS, GOVERNOR_FEED_FIELDS, QUALITY_STEPS } from '../../../engine/page/res-governor.ts'

// `RES_GOVERNOR_COLLECT=1` runs every assertion and counts the ones that fail (to say how many an older governor
// fails); else the first failure stops the run, as an assertion does.
const failures = []
const assert = process.env.RES_GOVERNOR_COLLECT === '1'
  ? Object.fromEntries(['ok', 'equal', 'deepEqual'].map((name) => [name, (...args) => { try { strict[name](...args) } catch (err) { failures.push(String(err.message).split('\n')[0]) } }]))
  : strict

const RANGE = { min: 0.5, max: 1, quality: 0.67 }

function replayFrame(g, at, r) {
  if (r[at.sampleScale] > 0) g.sample(r[at.sampleScale], r[at.sampleScaledMs], r[at.sampleFixedMs], r[at.sampleFrameMs] > 0 ? r[at.sampleFrameMs] : undefined, r[at.sampleAge])
  g.frame({ budgetMs: r[at.budgetMs], intervalMs: r[at.intervalMs], workCpuMs: r[at.workCpuMs], heldMs: r[at.heldMs], workMs: r[at.workMs], calm: r[at.calm] > 0, arriving: r[at.arriving] > 0, refreshMs: r[at.refreshMs], slowestMs: r[at.slowestMs], asked: r[at.asked] > 0 })
}

// `--replay <file.feed.json>`: what a real machine fed its governor (page/res-governor.ts `createGovernorFeed`, kept by
// test/play-gate.mjs beside its --json), through this one. Open loop: the gaps are those the machine drew under the
// governor it had, so this governor's answers are its own only until the two part ways (a lock it takes where the
// other did not changes no gap here). Said by the second: frames, late ones, the scale, steps shed and lock (L) the
// machine's governor left, then this one's; and the first frame at which each asked for a lock.
if (process.argv.includes('--replay')) {
  const { readFileSync } = await import('node:fs')
  const feed = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--replay') + 1], 'utf8'))
  const at = Object.fromEntries(feed.fields.map((name, i) => [name, i]))
  const g = createGovernor(feed.range ?? { min: 0.5, max: 1, quality: 0.8 })
  const rows = [], first = { was: -1, now: -1 }
  let ms = 0, second = { frames: 0, late: 0 }
  feed.rows.forEach((r, i) => {
    replayFrame(g, at, r)
    if (first.was < 0 && r[at.lockMs] > 0) first.was = i
    if (first.now < 0 && g.lockMs > 0) first.now = i
    ms += r[at.intervalMs]; second.frames++; if (r[at.intervalMs] > r[at.budgetMs] * 1.25) second.late++
    if (ms >= 1000) {
      rows.push(`#${String(i).padStart(4)} ${String(second.frames).padStart(2)} frames ${String(second.late).padStart(2)} late${r[at.arriving] > 0 ? ' (arriving)' : ''} · was ${r[at.scale]}/${r[at.shed]}${r[at.lockMs] > 0 ? ' L' : ''} · now ${g.scale}/${g.shed}${g.lockMs > 0 ? ' L' : ''} slow ${g.slowLateShare.toFixed(2)}`)
      ms -= 1000; second = { frames: 0, late: 0 }
    }
  })
  console.log(rows.join('\n'))
  console.log(`\nres-governor replay: ${feed.rows.length} frames of ${feed.profile ?? '?'}, ${feed.prefs ?? '?'} (${feed.site ?? '?'}): the machine's governor first asked for a lock at frame ${first.was}, this one at ${first.now}; ${g.visits} visits, lock changed ${g.lockChanges} times`)
  process.exit(0)
}

const B60 = 1000 / 60, B30 = 1000 / 30

/** A deterministic jitter in [-1, 1]. */
const noise = (i) => { const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) * 2 - 1 }

/**
 * Runs `frames` frames. `load(i)` gives K (ms at scale 1, before the fixed passes) and optionally `fixed`, `cpu`
 * (main-thread work, ms) and `jitter` (share of noise on each reading). Returns the scale trace and what changed.
 */
function run({ frames, load, budget = B60, role = 'drive', config = {}, clocked = true, start, lockMs = 0, range = RANGE }) {
  const g = createGovernor(range, config)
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

// ── 1. A step load: the scale drops within a few frames, then holds. Covers the panic drop (scale-first mode). ──
{
  // K 8 ms settles near full scale; at frame 600 the view gets 2.5x dearer (a tunnel mouth, the neon district).
  const load = (i) => ({ k: i < 600 ? 8 : 20 })
  const a = run({ frames: 1500, load, config: { shedFirst: false } })
  const settled = Math.sqrt((B60 * GOVERNOR_DEFAULTS.aimShare - 4) / 20)
  const reaction = firstBelow(a.scales, 600, settled + 0.05)
  assert.ok(reaction <= 12, `step: reached ${settled.toFixed(2)} in ${reaction} frames (want <= 12)`)
  assert.ok(changesIn(a.scales, 700, 1500) <= 2, `step: ${changesIn(a.scales, 700, 1500)} changes after settling`)
  const over = a.costs.slice(700).filter((c) => c > B60).length
  assert.equal(over, 0, `step: ${over} frames over budget after settling`)
  // Control: without the panic drop (smoothed readings only) it takes far longer.
  const noPanic = run({ frames: 1500, load, config: { shedFirst: false, panicConfirm: 1e9 } })
  assert.ok(firstBelow(noPanic.scales, 600, settled + 0.05) > 12, 'step control: without the panic drop the reaction should be slow')
  console.log(`res-governor step: ${a.scales[599].toFixed(3)} -> ${a.scales[1499].toFixed(3)} in ${reaction} frames (no panic: ${firstBelow(noPanic.scales, 600, settled + 0.05)})`)
}

// ── 2. A spike: one dear reading does not move the scale. Covers outlier rejection. ───────────────────────────
{
  const load = (i) => ({ k: i === 600 || i === 601 || i === 602 ? 30 : 10 })
  const a = run({ frames: 1200, load, config: { shedFirst: false } })
  assert.equal(changesIn(a.scales, 500, 1200), 0, `spike: ${changesIn(a.scales, 500, 1200)} changes around a one-reading spike`)
  const chase = run({ frames: 1200, load, config: { shedFirst: false, outlierRatio: Infinity, panicConfirm: 1 } })
  assert.ok(changesIn(chase.scales, 500, 1200) > 0, 'spike control: a governor that believes every reading should chase the spike')
  // Two dear readings in a row are not an outlier: they drop the scale (the step case's panic).
  const twice = run({ frames: 1200, load: (i) => ({ k: i >= 600 && i < 606 ? 30 : 10 }), config: { shedFirst: false } })
  assert.ok(twice.downs > 0, 'spike: two over-budget readings in a row should drop the scale')
  console.log(`res-governor spike: held at ${a.scales[700].toFixed(3)} (believing every reading: ${chase.downs} drops)`)
}

// ── 3. A slow ramp with noisy readings: the scale only falls, in few steps. Covers smoothing and the deadband. ──
{
  const load = (i) => ({ k: 8 + 12 * Math.min(1, i / 2400), jitter: 0.12 })
  const a = run({ frames: 2700, load, start: 1, config: { shedFirst: false } })
  assert.equal(a.ups, 0, `ramp: ${a.ups} raises while the load only grew`)
  assert.ok(a.downs <= 20, `ramp: ${a.downs} drops`)
  const over = a.costs.filter((c) => c > B60).length
  assert.ok(over <= 3, `ramp: ${over} frames over budget`)
  const raw = run({ frames: 2700, load, start: 1, config: { shedFirst: false, history: 1, deadband: 0, raiseDwell: 0, minChangeFrames: 0, outlierRatio: Infinity } })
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

// ── 5. Quality steps: shed in order, given back in reverse once they fit, without flapping. ────────────────────
{
  // Over at the minimum from 300 to 1500 (K 40 with 6 ms fixed), then cheap again.
  const load = (i) => ({ k: i >= 300 && i < 1500 ? 40 : 8, fixed: i >= 300 && i < 1500 ? 6 : 4 })
  const a = run({ frames: 3600, load, config: { shedFirst: false } })
  const order = []
  for (let i = 1; i < a.sheds.length; i++) if (a.sheds[i] !== a.sheds[i - 1]) order.push(a.sheds[i])
  const all = QUALITY_STEPS.length
  const up = Array.from({ length: all }, (_, i) => i + 1)
  assert.deepEqual(order, [...up, ...up.slice(0, -1).reverse(), 0], `steps: shed then restored as ${order.join(',')}`)
  assert.equal(all, 10)
  const firstShed = a.sheds.findIndex((s) => s > 0)
  assert.ok(a.scales[firstShed] <= RANGE.min + 1e-9, 'steps (legacy scale-first): shed only at the minimum scale')
  const quick = run({ frames: 3600, load: (i) => ({ k: Math.floor(i / 150) % 2 ? 40 : 8, fixed: Math.floor(i / 150) % 2 ? 6 : 4 }), config: { shedFirst: false, restoreDwell: 0, shedDwell: 1 } })
  const slow = run({ frames: 3600, load: (i) => ({ k: Math.floor(i / 150) % 2 ? 40 : 8, fixed: Math.floor(i / 150) % 2 ? 6 : 4 }), config: { shedFirst: false } })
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
  const noHold = run({ frames: 3600, clocked: false, load: () => ({ k: 15.5 }), config: { dropHolds: [0], probeDwell: 1, descendHold: 0, raiseCalmMs: 0 } })
  assert.ok(changesIn(noHold.scales, 600, 3600) > Math.max(12, edgeAfter * 2), `unclocked control: without holds it should saw (${changesIn(noHold.scales, 600, 3600)} vs ${edgeAfter})`)
  console.log(`res-governor unclocked: GPU-bound -> ${gpuBound.scales[1199].toFixed(3)}, CPU-bound held, edge ${edgeClimb} changes finding its level then ${edgeAfter} (no holds: ${changesIn(noHold.scales, 600, 3600)})`)
}

// ── 8. Pinned and resting. ─────────────────────────────────────────────────────────────────────────────────────
{
  const g = createGovernor(RANGE)
  g.pin(0.67, 'saved-scale')
  g.setRange({ min: 0.95, max: 1, quality: 1 }, true)
  assert.equal(g.floor, 0.67)
  assert.equal(g.activeFloor, g.scale)
  assert.equal(g.crispFloor, 0.95)
  assert.equal(g.pinnedReason, 'saved-scale')
  assert.throws(() => g.pin(NaN), RangeError)
  g.unpin()
  assert.equal(g.pinnedReason, null)
  assert.equal(g.scale, 0.95)
  g.setRange(RANGE)
  g.pin(0.8)
  assert.equal(g.pinnedReason, 'external')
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
    const { governorBudgetMs } = await import('../places/sf/main/frame-loop.ts')
    const { createRefreshMeter, qualitySpecFor, QUALITY_SPECS } = await import('../../../engine/page/perf-mode.ts')
    const { scaleRangeFor } = await import('../places/sf/main/boot.ts')
    const { BUDGETS, setBudgetTier } = await import('../../../engine/page/bay.ts')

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
    for (let i = 0; i < 75; i++) {
      if (i % 3 === 0) healthy.sample(healthy.scale, 74 * healthy.scale * healthy.scale, 6)
      healthy.frame({ budgetMs: bootPerfBudget, intervalMs: 80, workCpuMs: 4 })
    }
    assert.equal(healthy.scale, 0.5, `80 ms GPU frames with un-inflated budget drop scale to 0.50 (got ${healthy.scale})`)
    const inflated = createGovernor({ min: 0.5, max: 1, quality: 0.67 })
    for (let i = 0; i < 75; i++) {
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

    // 10c. Crisp Resolution First (#1598) floors & phone VRAM caps: phone ultra >= 0.90, desktop ultra >= 0.80.
    setBudgetTier('phone')
    // #1880: a preset change updates the range while a pin keeps full authority until explicitly released.
    const { profileStepMask } = await import('../../../engine/page/graphics-setup.ts')
    const { qualityProfileFor } = await import('../../../engine/page/perf-mode.ts')
    const mask = profileStepMask(qualityProfileFor('med', undefined, { phone: true }))
    const med = scaleRangeFor('tsr', 'med', false, true, null, mask)
    for (const reason of ['dynamic-off', 'manual-scale', 'saved-scale']) {
      const g = createGovernor(med)
      g.pin(0.59, reason)
      for (const range of [scaleRangeFor('off', 'min', true, true), med]) {
        g.setRange(range, true)
        for (let i = 0; i < 120; i++) g.frame({ budgetMs: B60, intervalMs: 50, workCpuMs: 4 })
        assert.deepEqual([g.role, g.pinnedReason, g.scale, g.shed], ['off', reason, 0.59, 0])
      }
      g.unpin()
      for (let i = 0; i < 180; i++) g.frame({ budgetMs: B60, intervalMs: 50, workCpuMs: 4 })
      assert.deepEqual([g.role, g.scale, g.shed], ['drive', 0.95, QUALITY_STEPS.length])
    }
    const phoneUltraRange = scaleRangeFor('tsr', 'ultra', false, true)
    assert.equal(phoneUltraRange.min, 0.9, `phone ultra min scale enforces crisp 0.90 floor (got ${phoneUltraRange.min})`)
    assert.equal(phoneUltraRange.driveMin, 0.9, `phone ultra driveMin enforces crisp 0.90 floor (got ${phoneUltraRange.driveMin})`)
    setBudgetTier('ultra')
    const deskUltraRange = scaleRangeFor('tsr', 'ultra', false, false)
    assert.equal(deskUltraRange.min, 0.85, `desktop ultra enforces crisp 0.85 min scale (got ${deskUltraRange.min})`)
    assert.equal(deskUltraRange.fastMin, 0.7, `desktop ultra may go to 0.7 under a fast limit (got ${deskUltraRange.fastMin})`)
    assert.equal(phoneUltraRange.fastMin, undefined, 'a phone has no lower floor for a fast limit')
    assert.equal(scaleRangeFor('off', 'ultra', false, false).fastMin, undefined, 'nor a picture no upscaler rebuilds')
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
    // #1880: with compact rg32uint statTex (24 B/px vs 32 B/px, allocated at target-fit allocSize), phone & xr
    // also resolve through the prepared path (>2x faster than single-pass legacy with zero DRS churn).
    for (const tier of ['phone', 'xr']) assert.equal(BUDGETS[tier].taaPrepared, true, `${tier} resolves through the compact prepared path`)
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
function play({ frames, gpu, kind = 'whole', seen = () => 1, thread = () => 3, refresh = B60, budget = B60, range = RANGE, config = {}, start, arriving = () => false, whole, interval, reads = () => true, clock, during, waits, slowest, pacer = true, asked = false }) {
  // (`interval(i, cost, prevWork)`: the frame's interval where the display's rule below is not the case; `reads(i, cost)`:
  // whether a whole reading comes for that frame; `clock(cost)`: what a partial clock reads, `[march, fixed]`;
  // `during(i, g)`: called before each frame; `waits(i, cost)`: how long after its refresh the frame began, ms;
  // `slowest`: Quality's lock on this display, ms; `pacer: false`: a pacer that is never asked for the governor's lock.)
  // Legacy #941 cases 11-30 default to `shedFirst: false` to preserve their exact scale-first lock timing assertions;
  // cases 31-35 below explicitly exercise the default `shedFirst: true` Crisp Resolution First governor (#1598).
  const g = createGovernor(range, { shedFirst: false, ...config })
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
    g.frame({ budgetMs: budget, intervalMs: gap, workCpuMs: work, heldMs: prevWork + (waits ? waits(i, cost) : 0), workMs: prevWork, refreshMs: refresh, slowestMs: slowest, arriving: arriving(i), asked })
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

// (For the lock's cases, 17 and 21 to 30.)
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
  // The M1 Pro at Medium in the chase, measured 2026-12-08: 43 to 47 frames a second at the 0.5 floor, so the frame
  // there is 22 to 23 ms and no picture reaches 60: 16.3 ms + 30.8 ms x scale^2 (24 at the floor, 21.9 with every
  // step shed), and its clock reads a quarter of that. The steps save 0.3 ms each. Frames as a swap chain shows them:
  // at the floor one and two refreshes long by turns, 22 ms apart on average, which is what the climb under the lock
  // reads the floor's frame from.
  const m1 = (load) => (i, s, shed) => ({ ms: (16.3 + 30.8 * s * s - 0.3 * shed) * load(i), scaled: 30.8 * s * s * load(i) })
  const a = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8, interval: swapChain() })
  const floorGap = 2 * B60
  const visited = a.sheds.filter((n) => n > 0).length, back = firstAt(0, 3600, (i) => a.paces[i] > 0 && a.sheds[i] === 0 && a.scales[i] >= 0.6)
  const decided = a.paces.findIndex((p) => p > 0), visits = visitsOf(a, decided)
  assert.ok(Math.max(...a.sheds) === QUALITY_STEPS.length && Math.min(...a.scales) === 0.5, 'floor: it goes to the floor and sheds every step before it gives up the frame')
  assert.ok(Math.abs(a.g.paceMs - floorGap) < 0.01 && a.g.given, `floor: the picture is fitted to the frame the floor gives (33.3 ms, got ${a.g.paceMs})`)
  // (To the aim of the lock's frame, 28.3 ms: scale 0.6 is 27.4 and 0.65 is 29.3.)
  assert.ok(a.sheds[3599] === 0 && a.scales[3599] >= 0.55 && a.scales[3599] <= 0.65, `floor: the picture comes back to what fits the lock's frame (scale ${a.scales[3599]}, ${a.sheds[3599]} steps shed)`)
  assert.ok(back <= 900, `floor: back within ${back} frames (want <= 900: 30 s at the 30 a second it runs at)`)
  // One visit decides (every step shed at once for half a second, not seven steps over four), and the floor is asked
  // again after 10 s, 20 s more and 80 s more (at 30 a second: 300, 600 and 2400 frames: rare once the lock has been
  // confirmed twice), each visit a few frames.
  assert.ok(decided <= 240, `floor: decided after ${decided} frames (want <= 240: the way down and one visit)`)
  assert.ok(visited <= 120, `floor: ${visited} frames with steps shed (want <= 120 in two minutes)`)
  assert.deepEqual(visits.map((at, n) => Math.round((at - (n ? visits[n - 1] : decided)) / 150)), [2, 4, 16], `floor: asked again after ${visits.map((at, n) => at - (n ? visits[n - 1] : decided)).join(', ')} frames (want about 300, 600, 2400)`)
  assert.ok(shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1) <= 0.01, `floor: ${shareOf(a.gaps, 1800, 3600, (g) => g > floorGap + 1)} of frames slower than the floor's after it settles`)
  // (A visit and its way back, and a probe now and then past where the clock leaves room, undone at its first late frame.)
  assert.ok(changesIn(a.scales, 1800, 3600) <= 3 * visits.filter((at) => at >= 1800).length + 6, `floor: ${changesIn(a.scales, 1800, 3600)} changes in the last minute`)
  // Its dwells are counted in frames of the mode's rate: the climb at the floor's 30 a second is no slower than at 60
  // (0.05 every half second while the clock leaves room: two raises from the floor to 0.6).
  const climbed = firstAt(decided, 3600, (i) => a.scales[i] >= 0.6)
  assert.ok(climbed <= 60, `floor: from the floor to 0.6 in ${climbed} frames at 30 a second (want <= 60; counted in frames it was twice that)`)
  // A frame also begins long after its refresh when it is the GPU that is behind (10 ms here, on every late frame): that
  // is not the thread's hand in it. Read as such, the M1 Pro's floor was taken for the thread's doing: the frame stayed
  // the mode's, the picture rose until most frames were late against it, and one frame in eight took three refreshes.
  const behind = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8, interval: swapChain(), waits: (_i, cost) => (cost.ms > B60 ? 10 : 0) })
  assert.ok(Math.abs(behind.g.paceMs - floorGap) < 0.01 && shareOf(behind.gaps, 1800, 3600, (g) => g > floorGap + 1) <= 0.01, `floor: a GPU that is behind is not the thread's hand (fitted to ${behind.g.paceMs.toFixed(1)} ms, ${shareOf(behind.gaps, 1800, 3600, (g) => g > floorGap + 1)} of frames slower than the floor's)`)
  // Control: without the return it sits at the floor with every step shed, for the same 30 a second.
  const stuck = play({ frames: 3600, gpu: m1(() => 1), kind: 'partial', seen: () => 0.25, start: 0.8, interval: swapChain(), config: { returnPicture: false } })
  assert.ok(stuck.scales[3599] === 0.5 && stuck.sheds[3599] === QUALITY_STEPS.length && Math.max(...stuck.locks) === 0 && evenOf(stuck, 1800) < 0.9, 'floor control: without the return the picture stays given up, and its frames mixed')
  // The cost halves (the chase ends): the clock's own drop sends one short visit to the floor, the frames come on
  // time there, and the mode's frame is back within seconds.
  const eased = play({ frames: 4200, gpu: m1((i) => (i < 2400 ? 1 : 0.5)), kind: 'partial', seen: () => 0.25, start: 0.8, interval: swapChain() })
  const again = firstAt(2400, 4200, (i) => eased.paces[i] === 0 && eased.gaps[i] <= B60 + 1)
  assert.ok(again <= 180, `floor: the mode's frame is back ${again} frames after the cost halves (want <= 180)`)
  assert.ok(shareOf(eased.gaps, 3000, 4200, (g) => g > B60 + 1) <= 0.02 && eased.sheds[4199] === 0, 'floor: and it holds, with the steps back')
  // The clock drops and the frame does not (what the clock times got cheaper, the rest did not): the visit finds the
  // frames still late and goes straight back to the picture it had.
  const fooled = play({ frames: 4200, gpu: m1(() => 1), kind: 'partial', seen: (i) => (i < 2400 ? 0.25 : 0.17), start: 0.8, interval: swapChain() })
  const went = firstAt(2400, 4200, (i) => fooled.scales[i] === 0.5 && fooled.sheds[i] === QUALITY_STEPS.length)
  const home = firstAt(2400 + went, 4200, (i) => fooled.sheds[i] === 0 && fooled.locks[i] > 0 && fooled.scales[i] >= fooled.scales[2399] * 0.9 - 0.026)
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
  const before = a.scales[299], deepest = a.sheds[899]
  // (Down: until the last step it shed for the load, after the one visit that asked the floor with all of them shed
  // and found it fits. Back: every step given back and the scale where it was.)
  let down = 0
  for (let i = 301; i < 900; i++) if (a.sheds[i] !== a.sheds[i - 1]) down = i - 300
  assert.ok(Math.max(...a.locks) === 0, 'recover: a floor that fits with steps shed takes no lock')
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
  const span = (from, to) => { let ms = 0; for (let i = Math.max(0, from); i < Math.min(to, paced.gaps.length); i++) ms += paced.gaps[i]; return ms }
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
  // (To the aim of the floor's frame, 28.3 ms: scale 0.575 with no step shed is 27.2, and 0.6 is over it.)
  assert.ok(a.sheds[1799] <= 1 && a.scales[1799] >= 0.55, `whole floor: the picture comes back (scale ${a.scales[1799]}, ${a.sheds[1799]} shed)`)
  assert.ok(Math.max(...a.sheds.slice(0, 1800)) === QUALITY_STEPS.length, 'whole floor: only after the floor was read with every step shed')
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
  assert.ok(whole - freed <= QUALITY_STEPS.length * 150 + 240, `burst: every step is back ${whole - freed} frames after that (one step every 150 frames plus the probe hold)`)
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
  const never = play({ frames: 6000, gpu: storm, kind: 'partial', clock: blind, start: 0.8, config: { visitHolds: [10_000, 1e12] } })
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

// ── 17. Whoever looks to blame: a thread that works half the frame in ordinary play does not hide a GPU that is late. ──
{
  // The owner's MacBook at 1920 x 1080, Medium, as its feed was kept on 2026-12-08 (`mac-g5/diag-desktop-med`): the
  // thread's own work is 7 ms at the median and 11.5 at the slow one in ten, the same before a late frame as before
  // one on time; and a frame on time begins 10 ms after its refresh, a late one 2 (the GPU is behind: the browser
  // holds the next frame back). The rule before this one called a late frame partly the thread's at half a frame of
  // its work and left one out where work and wait made 85% of the frame: on that machine it withheld the lock for
  // 23 s at 39 to 48 frames a second.
  const m1 = (i, s, shed) => { const j = 0.6 + 0.8 * chance(i); return { ms: (16 + 32 * s * s - 0.3 * shed) * j, scaled: 32 * s * s * j } }
  const busy = (i) => 7 + 4 * chance(i * 7 + 3)
  const behind = (_i, cost) => (cost.ms > B60 ? 2 : 10)
  const a = play({ frames: 1800, gpu: m1, kind: 'partial', seen: () => 0.25, thread: busy, waits: behind, start: 0.63, slowest: 2 * B60, interval: swapChain() })
  const taken = lockedAt(a)
  assert.ok(taken > 0 && msOf(a, 0, taken) <= 3000, `blame: 7 to 11 ms of thread in every frame and a GPU that is late: locked after ${taken < 0 ? 'never' : Math.round(msOf(a, 0, taken))} ms (want <= 3000)`)
  // Control: a late frame called the thread's at half a frame of its work, as before: no lock in thirty seconds.
  const blamed = play({ frames: 1800, gpu: m1, kind: 'partial', seen: () => 0.25, thread: () => 9, waits: behind, start: 0.63, slowest: 2 * B60, interval: swapChain(), config: { heldShare: 0.5 } })
  assert.ok(lockedAt(blamed) < 0, 'blame control: with half a frame of thread work taken for its doing the lock should be withheld')
  // One frame in four late at any picture with 11 ms of the thread in each (a cheap GPU: 12 ms at scale 1). Before,
  // this moved nothing; by the lead's ruling of 2026-12-08 the lock is taken where it helps, whoever looks to blame:
  // the floor is asked, cannot hold the rate either, and the frames come evenly at 30 with the picture given back.
  const gpu = (i, s, shed) => ({ ms: 6 + 6 * s * s, scaled: 6 * s * s })
  const missing = (i, c, held, lock = 0) => Math.max(i >= 600 && i % 4 === 0 ? 2 : 1, Math.ceil(Math.max(c.ms, held, lock) / B60 - 1e-9)) * B60
  const quarter = play({ frames: 3600, gpu, kind: 'partial', seen: () => 0.25, thread: (i) => (i < 600 ? 5 : 11), interval: missing, start: 1, slowest: 2 * B60 })
  const at = lockedAt(quarter)
  assert.ok(Math.min(...quarter.scales.slice(0, 600)) === 1 && at > 600 && msOf(quarter, 600, at) <= 8000, `blame: one frame in four late whatever the picture: locked ${at < 0 ? 'never' : Math.round(msOf(quarter, 600, at)) + ' ms'} after it began (want <= 8000: the way down from scale 1 first)`)
  assert.ok(quarter.sheds[3599] === 0 && quarter.scales[3599] >= 0.9 && evenOf(quarter, at + 60) >= 0.95, `blame: and the picture is given back under it (scale ${quarter.scales[3599]}, ${quarter.sheds[3599]} shed, ${evenOf(quarter, at + 60).toFixed(3)} even)`)
  // Without a clock (a phone) no lock is taken, as before: the picture comes down and stays.
  const phone = play({ frames: 3600, gpu, kind: 'none', thread: (i) => (i < 600 ? 5 : 11), interval: missing, start: 1 })
  assert.ok(Math.max(...phone.locks) === 0 && !phone.g.given, 'blame: without a clock no lock is taken')
  // A busy thread (10 ms) does not hide a GPU that is truly over: every frame late, the picture comes down.
  const over = play({ frames: 1200, gpu: (_i, s) => ({ ms: 6 + 26 * s * s, scaled: 26 * s * s }), kind: 'none', thread: () => 10, start: 1 })
  assert.ok(over.scales[1199] <= 0.65 && shareOf(over.gaps, 600, 1200, (g) => g > B60 + 1) <= 0.05, `blame: a GPU truly over with a busy thread still comes down (scale ${over.scales[1199]})`)
  console.log(`res-governor blame: the MacBook's thread (7 to 11 ms a frame) and a late GPU: locked after ${Math.round(msOf(a, 0, taken))} ms (blamed at half a frame: never); one frame in four late at any picture: locked ${Math.round(msOf(quarter, 600, at))} ms on, picture back at ${quarter.scales[3599]}`)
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
  const model = play({ frames: 5400, gpu: split, start: 1, config: { visitHolds: [1e12] } })
  // A tier change (another floor) asks afresh.
  const g = createGovernor(RANGE)
  for (let i = 0; i < 1500; i++) { if (i % 3) g.sample(g.scale, 40 * g.scale * g.scale, 0, 14 + 40 * g.scale * g.scale - 0.5 * g.shed); g.frame({ budgetMs: B60, intervalMs: 2 * B60, workCpuMs: 3, refreshMs: B60 }) }
  assert.ok(g.paceMs > B60 && g.given, 'tier: held at the floor\'s frame')
  g.setRange({ ...RANGE })
  assert.ok(g.paceMs > B60, 'tier: the same range again changes nothing')
  // Another tier on the same range (High, Med and Min share one, #941) asks afresh when it says so: a lock kept from
  // the tier before would have the settler lower the next tier too, and the one after, without either being asked.
  const h = createGovernor(RANGE)
  for (let i = 0; i < 1500; i++) { if (i % 3) h.sample(h.scale, 40 * h.scale * h.scale, 0, 14 + 40 * h.scale * h.scale - 0.5 * h.shed); h.frame({ budgetMs: B60, intervalMs: 2 * B60, workCpuMs: 3, refreshMs: B60 }) }
  assert.ok(h.given, 'tier: held before the change')
  h.setRange({ ...RANGE }, true)
  assert.ok(h.paceMs === 0 && !h.given, `tier: a new tier on the same range lets the hold go (fitted to ${h.paceMs})`)
  assert.ok(h.lateShare === 0 && h.slowLateShare === 0, 'tier: and the late frames averaged for the old tier are let go')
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
  console.log(`res-governor floor's reading: let go ${firstAt(2400, 5400, (i) => a.paces[i] === 0 && a.sheds[i] < QUALITY_STEPS.length)} frames after the floor fits (the model alone, split fitted at ${(model.g.grow ?? 1).toFixed(2)}: fitted to ${model.g.paceMs.toFixed(1)} ms at the end); a new floor asks afresh; readings stopped: back at ${starved.scales[2699]} (held: ${frozen.scales[2699]})`)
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

// ── 21. Under a lock the picture keeps headroom: a frame late at 30 is three refreshes long. ───────────────────────
{
  // The M1 Pro's cost with a quarter of jitter: at the floor nothing is later than 33 ms; at scale 0.8 nearly half the
  // frames take a third refresh. Under the lock the picture stops where under one frame in a hundred does (the
  // MacBook's climbed until 2 to 4.5% did, 2026-12-08).
  const noisy = (i, s, shed) => { const j = 1 + 0.25 * noise(i); return { ms: (12.8 + 30.8 * s * s - 0.3 * shed) * j, scaled: 30.8 * s * s * j } }
  // And the same machine with one frame in twenty-five half as dear again (a crash's wear, a block arriving): over
  // scale 0.55 each of those is three refreshes long, and never two of them come close enough for the quick average.
  const spiky = (i, s, shed) => { const j = chance(i) < 0.04 ? 1.5 : 1; return { ms: (12.8 + 30.8 * s * s - 0.3 * shed) * j, scaled: 30.8 * s * s * j } }
  for (const gpu of [noisy, spiky]) {
    const a = play({ frames: 5400, gpu, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60 }), taken = lockedAt(a)
    const slow = shareOf(a.gaps, taken, 5400, (g) => g > 2 * B60 + 1)
    assert.ok(taken > 0 && slow < 0.01 && a.sheds[5399] === 0, `headroom (${gpu === noisy ? 'jitter' : 'spikes'}): ${slow.toFixed(4)} of frames under the lock three refreshes long (want < 0.01), ${a.sheds[5399]} steps shed`)
  }
  const a = play({ frames: 5400, gpu: spiky, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60 })
  const taken = lockedAt(a)
  const slow = shareOf(a.gaps, taken, 5400, (g) => g > 2 * B60 + 1), early = shareOf(a.gaps, taken, taken + 900, (g) => g > 2 * B60 + 1)
  assert.ok(taken > 0 && slow < 0.01 && early < 0.01, `headroom: ${slow.toFixed(4)} of frames under the lock three refreshes long, ${early.toFixed(4)} of its first 30 s (want < 0.01)`)
  assert.ok(a.scales[5399] >= 0.55 && a.sheds[5399] === 0, `headroom: and the picture is still given back, to where the spikes fit (scale ${a.scales[5399]})`)
  const lax = play({ frames: 5400, gpu: spiky, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, config: { lockLate: Infinity } })
  const laxSlow = shareOf(lax.gaps, lockedAt(lax), 5400, (g) => g > 2 * B60 + 1)
  assert.ok(laxSlow > slow * 2 + 0.02, `headroom control: read against the quick average alone the picture should climb into a slower frame (${laxSlow.toFixed(3)})`)
  console.log(`res-governor headroom: under the lock ${slow.toFixed(4)} of frames three refreshes long, scale up to ${Math.max(...a.scales.slice(taken))} (no headroom: ${laxSlow.toFixed(3)})`)
}

// ── 22 to 27 (#941, even frames): where the mode's rate cannot be held, the pacer is asked for the next whole fraction
//       of the refresh that can be, and frames come evenly at it. Each of these fails on a governor without `lockMs`. ──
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
  assert.ok(a.sheds[taken + letGo] === QUALITY_STEPS.length && visitMs <= 300, `lock: the visit that finds the floor late lets go for ${Math.round(visitMs)} ms (want <= 300: it is over at the late frame that settles it)`)
  // Control: a visit that runs its whole length lets the lock go for seconds, a burst of 40 to 60 frames a second.
  const whole = play({ frames: 2400, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, interval: swapChain(), config: { visitEarly: false } })
  const wTaken = lockedAt(whole), wLetGo = firstAt(wTaken, 2400, (i) => whole.locks[i] === 0)
  assert.ok(msOf(whole, wTaken + wLetGo, wTaken + wLetGo + firstAt(wTaken + wLetGo, 2400, (i) => whole.locks[i] > 0)) > 1000, 'lock control: a visit with no early answer should let the lock go for a second and more')
  const second = firstAt(taken + letGo + back, 2400, (i) => a.locks[i] === 0)
  assert.ok(msOf(a, taken + letGo + back, taken + letGo + back + second) >= 20_000 - 50, 'lock: and the next visit is 20 s on')
  // Twice confirmed, the floor is asked rarely: 80 s on, then every 160 s (a visit is a burst of frames at another rate).
  const long = play({ frames: 6000, gpu: m1, kind: 'partial', seen: () => 0.25, start: 0.8, slowest: 2 * B60, interval: swapChain() })
  const asked = visitsOf(long, lockedAt(long) + 1)
  assert.ok(asked.length >= 3 && Math.abs(msOf(long, asked[1], asked[2]) - 80_000) < 2000, `lock: the third visit is ${Math.round(msOf(long, asked[1], asked[2]) / 1000)} s after the second (want 80)`)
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

// ── 23. The lock is taken where it helps and not where it does not: under 85% of frames on the mode's beat at the
//       floor takes it within 3 s; 90% or more never does (the play gate passes such a run); 95% lets it go. ───────────
{
  const at = (p, start, config = {}, frames = 3600) => { const a = play({ frames, gpu: near(p), kind: 'partial', seen: () => 0.25, start, slowest: 2 * B60, config }); const taken = lockedAt(a); return { a, taken, ms: taken < 0 ? Infinity : msOf(a, 0, taken) } }
  /** Times the picture's lock was let go for good (a visit that found the mode's frame), not a visit's own pause. */
  const releases = (a) => { let n = 0; for (let i = 1; i < a.paces.length; i++) if (a.paces[i] === 0 && a.paces[i - 1] > 0 && a.sheds[i - 1] < QUALITY_STEPS.length && !(a.sheds[i] === QUALITY_STEPS.length && a.locks[i] === 0 && a.paces.slice(i, i + 400).some((p) => p > 0))) n++; return n }
  // One frame in three late (the MacBook's 39 to 45 frames a second): locked within 3 s from the floor or near it; one
  // in four too. From scale 0.8 the way down comes first, a tenth at a time (a picture between may hold the rate).
  const third = at(0.33, 0.55), fourth = at(0.25, 0.55), far = at(0.33, 0.8)
  assert.ok(third.ms <= 3000 && fourth.ms <= 3000, `take: one frame in three late, locked after ${Math.round(third.ms)} ms; one in four, ${Math.round(fourth.ms)} ms (want <= 3000)`)
  assert.ok(far.ms <= 3500, `take: one in three from scale 0.8, locked after ${Math.round(far.ms)} ms (want <= 3500)`)
  // One in five is 80% on the beat: taken, once a visit's frames say so (they are the evidence; 8 s at most here).
  const fifth = at(0.2, 0.55)
  assert.ok(fifth.ms <= 8000, `take: one frame in five late, locked after ${Math.round(fifth.ms)} ms (want <= 8000)`)
  const settled = firstAt(0, 3600, (i) => msOf(third.a, 0, i) >= 3000), end = firstAt(0, 3600, (i) => msOf(third.a, 0, i) >= 30_000)
  assert.ok(evenOf(third.a, settled, end) >= 0.95, `take: ${evenOf(third.a, settled, end).toFixed(3)} of gaps even after the first 3 s (want >= 0.95)`)
  // Control: with no lock to take it stays at 60 with one frame in three late, for good.
  const content = at(0.33, 0.55, { takeShare: Infinity })
  assert.ok(content.taken < 0 && evenOf(content.a, 180, 3600) < 0.9, `take control: with the lock off the frames should stay mixed (${content.taken < 0 ? 'no lock' : 'locked'}, ${evenOf(content.a, 180, 3600).toFixed(3)} even)`)
  // Nine frames in ten on the beat, or more, take no lock in five minutes, and no step is left shed for the asking:
  // one in 30, in 20, in 16 late (the review of #1014: every step was shed for 23 to 84% of five minutes there; main,
  // 0.5 to 2%), and one in 12 and in 11 (locked for 91% of them before).
  const said = []
  for (const p of [0.03, 0.04, 0.05, 0.06, 0.08, 0.09]) {
    const a = play({ frames: 18_000, gpu: near(p), kind: 'partial', seen: () => 0.25, start: 0.6, slowest: 2 * B60 })
    const allShed = shareOf(a.sheds, 0, 18_000, (n) => n === QUALITY_STEPS.length)
    assert.ok(lockedAt(a) < 0, `no lock: ${Math.round(100 - p * 100)}% of frames on the beat took a lock`)
    assert.ok(allShed <= (p <= 0.06 ? 0.02 : 0.05) && a.sheds[17_999] === 0, `no lock: ${Math.round(p * 100)}% late: every step shed for ${(allShed * 100).toFixed(1)}% of five minutes (want <= ${p <= 0.06 ? 2 : 5}%: main's 0.5 to 2 and 5), ${a.sheds[17_999]} at the end`)
    said.push(`${Math.round(p * 100)}%: ${(allShed * 100).toFixed(1)}%`)
  }
  // Control: asked at one frame in twenty, the floor is visited again and again, or locked.
  const eager = play({ frames: 18_000, gpu: near(0.06), kind: 'partial', seen: () => 0.25, start: 0.6, slowest: 2 * B60, config: { takeShare: 0.05, releaseShare: 0.02 } })
  assert.ok(lockedAt(eager) >= 0 || shareOf(eager.sheds, 0, 18_000, (n) => n === QUALITY_STEPS.length) > 0.05, 'no lock control: asked at one in twenty the floor should be locked or left with its steps shed')
  // Between the two (85 to 90% on the beat) either may be: but a lock taken is never let go and taken again, since
  // letting go asks for 95%. Five minutes at 10, 12 and 15% late: no release.
  for (const p of [0.1, 0.12, 0.15]) { const a = at(p, 0.6, {}, 18_000).a; assert.equal(releases(a), 0, `no flap: ${Math.round(p * 100)}% late: the lock was let go ${releases(a)} times in five minutes`) }
  // A floor that comes to hold the rate (one frame in three late for 7 s, then one in thirty): the first visit after
  // lets the lock go, and the steps it kept shed come back.
  const eased = play({ frames: 3600, gpu: near((i) => (i < 300 ? 0.33 : 0.03)), kind: 'partial', seen: () => 0.25, start: 0.55, slowest: 2 * B60 })
  const took = lockedAt(eased), freed = firstAt(took, 3600, (i) => eased.paces[i] === 0 && eased.locks[i] === 0 && eased.gaps[i] <= B60 + 1 && eased.paces.slice(i, i + 300).every((p) => p === 0))
  assert.ok(took > 0 && msOf(eased, took, took + freed) <= 10_000 + 2500, `release: a floor 97% on the beat lets the lock go ${Math.round(msOf(eased, took, took + freed))} ms after it was taken (want <= 12500: the first visit, 10 s on)`)
  assert.ok(eased.sheds[3599] === 0 && Math.max(...eased.paces.slice(took + freed)) === 0, `release: and it stays let go, with the steps back (${eased.sheds[3599]} shed)`)
  // Control: asked for one late frame in a hundred, a floor at one in thirty keeps the lock.
  const strict = play({ frames: 3600, gpu: near((i) => (i < 300 ? 0.33 : 0.03)), kind: 'partial', seen: () => 0.25, start: 0.55, slowest: 2 * B60, config: { releaseShare: 0.005 } })
  assert.ok(strict.g.given, 'release control: asked for one late frame in two hundred the lock should be kept')
  // One frame in thirty late is a rate that is held: no visit in two minutes, and the picture is not brought down for it.
  const fine = play({ frames: 7200, gpu: near(0.03), kind: 'partial', seen: () => 0.25, start: 0.67, slowest: 2 * B60 })
  assert.ok(lockedAt(fine) < 0 && fine.g.visits === 0 && Math.min(...fine.scales) >= 0.6, `no lock: one frame in thirty late takes no lock (lowest scale ${Math.min(...fine.scales)}, ${fine.g.visits} visits)`)
  console.log(`res-governor take and leave: late at the floor one frame in three: 30 asked after ${Math.round(third.ms)} ms (from 0.8: ${Math.round(far.ms)}), one in four ${Math.round(fourth.ms)}, one in five ${Math.round(fifth.ms)} (lock off: never, ${evenOf(content.a, 180, 3600).toFixed(3)} even); no lock in five minutes, every step shed for ${said.join(', ')}; a floor back at 97%: let go ${Math.round(msOf(eased, took, took + freed))} ms after the lock`)
}

// ── 24. Late frames the thread made take no lock: a crash's slow frames, and long tasks between frames. ─────────────
{
  // A machine that holds 60 only at its floor (10 ms there), and a crash: for four seconds the thread works 30 to 60 ms
  // a frame (the ROG Ally's `steer` and `draw` laps in a pile-up). Its own work overran the frame: no picture and no
  // lock would have made those frames sooner.
  const holds = (_i, s, shed) => ({ ms: 6 + 16 * s * s - 0.2 * shed, scaled: 16 * s * s })
  const crash = (i) => (i >= 600 && i < 690 ? 30 + 30 * ((noise(i) + 1) / 2) : 3)
  // (Through four seconds of it the thread's smoothed work alone says the frame is the thread's, `cpuBoundShare`; a
  // 26 ms lap every third frame stays under that, and is held by each late frame's own work, `heldShare`.)
  const laps = (i) => (i >= 600 && i < 840 && i % 3 === 0 ? 26 : 3)
  for (const thread of [crash, laps]) {
    const x = play({ frames: 1800, gpu: holds, kind: 'partial', seen: () => 0.25, thread, start: 0.5, slowest: 2 * B60 })
    assert.ok(lockedAt(x) < 0 && x.g.visits === 0 && Math.max(...x.sheds) === 0, `thread (${thread === crash ? 'a crash' : 'a lap every third frame'}): no lock, no visit, nothing shed (${x.g.visits} visits)`)
  }
  const a = play({ frames: 1800, gpu: holds, kind: 'partial', seen: () => 0.25, thread: laps, start: 0.5, slowest: 2 * B60 })
  assert.ok(lockedAt(a) < 0 && a.g.lockChanges === 0 && a.g.visits === 0 && Math.max(...a.sheds) === 0, `thread: a crash's slow frames take no lock and shed nothing (${a.g.lockChanges} lock changes, ${a.g.visits} visits)`)
  // Control: with every late frame counted as the GPU's, the floor is asked in the middle of the crash and the lock taken.
  const counted = play({ frames: 1800, gpu: holds, kind: 'partial', seen: () => 0.25, thread: laps, start: 0.5, slowest: 2 * B60, config: { heldShare: Infinity } })
  assert.ok(lockedAt(counted) >= 600 && lockedAt(counted) < 840, `thread control: counted as the GPU's, the thread's late frames should take the lock (${lockedAt(counted)})`)
  // Long tasks between frames (a collection, a worker's answer decoded): each frame begins 40 ms after its refresh,
  // with little work of its own. The same: no lock; counted, a lock.
  const tasks = (i) => (i >= 600 && i < 690 ? 40 : 0)
  const late = (i, c, held, lock = 0) => Math.ceil(Math.max(c.ms, held, tasks(i), lock, B60) / B60 - 1e-9) * B60
  const b = play({ frames: 1800, gpu: holds, kind: 'partial', seen: () => 0.25, waits: (i) => tasks(i), interval: late, start: 0.5, slowest: 2 * B60 })
  const bCounted = play({ frames: 1800, gpu: holds, kind: 'partial', seen: () => 0.25, waits: (i) => tasks(i), interval: late, start: 0.5, slowest: 2 * B60, config: { heldShare: Infinity } })
  assert.ok(lockedAt(b) < 0 && b.g.visits === 0 && lockedAt(bCounted) >= 600, `thread: long tasks take no lock (${b.g.visits} visits; counted as the GPU's: locked at frame ${lockedAt(bCounted)})`)
  // With a whole cost the lock is the model's (the passes read), so a crash cannot take it whatever is counted; its
  // late frames must still not bring the picture down.
  const w = play({ frames: 1800, gpu: holds, kind: 'whole', thread: crash, start: 0.67, slowest: 2 * B60 })
  assert.ok(lockedAt(w) < 0 && Math.min(...w.scales) >= 0.6, `thread (whole cost): no lock, and the picture stays (lowest scale ${Math.min(...w.scales)})`)
  console.log(`res-governor thread's late frames: no lock for a crash or for long tasks (counted as the GPU's: locked at frames ${lockedAt(counted)} and ${lockedAt(bCounted)})`)
}

// ── 25. A whole cost: the lock is the model's, taken within 3 s, and a visit reads the floor's passes without letting
//       it go; nor is it let go when the readings stop. ────────────────────────────────────────────────────────────────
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
  // An integrated GPU (the review of #1014): 23.5 ms at the floor, 20.7 with every step shed, frames as a swap chain
  // gives them. One visit reads the floor with every step shed: locked within 3 s (shed one every 45 frames first, it
  // took 9 s at 45 frames a second). Then the stamps stop for 300 frames: the lock is kept. Then the scene gets 45% cheaper.
  const intel = (i, s, shed) => { const l = i < 6000 ? 1 : 0.55; return { ms: (16 + 30 * s * s - 0.4 * shed) * l, scaled: 12 * s * s * l } }
  const b = play({ frames: 9000, gpu: intel, start: 0.67, slowest: 2 * B60, interval: swapChain(), reads: (i) => !(i >= 3000 && i < 3300) })
  const at = lockedAt(b), end = firstAt(0, 9000, (i) => msOf(b, 0, i) >= 30_000)
  assert.ok(at > 0 && msOf(b, 0, at) <= 3000, `whole lock: an integrated GPU's lock is taken after ${at < 0 ? 'never' : Math.round(msOf(b, 0, at))} ms (want <= 3000)`)
  assert.ok(evenOf(b, 0, end) >= 0.9, `whole lock: its first 30 s are ${evenOf(b, 0, end).toFixed(3)} even, from the page's first frame (want >= 0.9)`)
  assert.equal(shareOf(b.locks, at, 6000, (l) => l === 0), 0, 'whole lock: kept through 300 frames without a reading')
  const let_go = firstAt(6000, 9000, (i) => b.locks[i] === 0)
  assert.ok(msOf(b, 6000, 6000 + let_go) <= 12_000 && b.g.lockChanges === 2, `whole lock: let go ${Math.round(msOf(b, 6000, 6000 + let_go))} ms after the scene got cheaper, and the lock changed ${b.g.lockChanges} times in all`)
  // A floor the steps do buy (20 ms there, 11.6 with every step shed) takes no lock: the visit reads it, and the steps
  // are then shed one at a time, each with its saving measured.
  const bought = play({ frames: 1800, gpu: (_i, s, shed) => ({ ms: 5 + 60 * s * s - 1.2 * shed, scaled: 60 * s * s }), start: 1, slowest: 2 * B60 })
  assert.ok(lockedAt(bought) < 0 && visitsOf(bought).length === 1 && bought.sheds[1799] >= 3 && bought.sheds[1799] < QUALITY_STEPS.length, `whole lock: a floor that fits with steps shed is not locked (${visitsOf(bought).length} visit, ${bought.sheds[1799]} steps shed at the end)`)
  console.log(`res-governor whole lock: asked of the pacer for ${freed} frames, ${visits.length} visits under it, let go ${taken + freed - 2400} frames after the floor fits; an integrated GPU: locked after ${Math.round(msOf(b, 0, at))} ms, ${evenOf(b, 0, end).toFixed(3)} even over its first 30 s, kept without readings`)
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
  const a = waverRun(), flat = waverRun({ visitHolds: [10_000] })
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

// ── 29. The holds are times, whatever the display: a lock is kept 10 s before its floor is first asked again. ───────
{
  // [Hz, the mode's refreshes a frame, Quality's, the floor's frame ms]. Counted in frames of the mode's rate (each
  // interval rounded to a whole number of them) the first hold was 7.5 s on 120 Hz, 6.4 on 144, 14.5 on 165 at 41.25.
  const said = []
  for (const [hz, own, quality, floorMs] of [[60, 1, 2, 22], [120, 2, 4, 21], [144, 2, 4, 20], [165, 3, 5, 22], [165, 3, 5, 27], [240, 4, 8, 22]]) {
    const refresh = 1000 / hz
    const a = play({ frames: 6000, gpu: (i, s, shed) => ({ ms: (floorMs + 30 * (s * s - 0.25) - 0.05 * shed) * (0.95 + 0.1 * chance(i)), scaled: 30 * s * s }), kind: 'partial', seen: () => 0.25, start: 0.6, refresh, budget: own * refresh, slowest: quality * refresh })
    const taken = lockedAt(a), letGo = firstAt(taken, 6000, (i) => a.locks[i] === 0), ms = msOf(a, taken, taken + letGo)
    assert.ok(taken > 0 && ms >= 10_000 - 50 && ms <= 10_600, `holds: ${hz} Hz, locked at ${Math.round(100_000 / a.locks[taken]) / 100} fps: kept ${Math.round(ms)} ms before the first visit (want 10 s)`)
    said.push(`${hz} Hz at ${Math.round(100_000 / a.locks[taken]) / 100}: ${Math.round(ms)}`)
  }
  console.log(`res-governor holds (ms a lock is kept before its floor is first asked): ${said.join(' · ')}`)
}

// ── 30. Another display, or another rate, under a lock: the lock is fitted again at once, or the floor asked afresh. ─
{
  /** A governor locked on `hz` (its mode `own` refreshes a frame, Quality's `quality`) by a floor of `floorMs`. */
  const locked = (hz, own, quality, floorMs) => {
    const refresh = 1000 / hz, g = createGovernor(RANGE)
    g.pin(0.6); g.unpin()
    for (let i = 0; i < 900 && !(g.lockMs > 0); i++) {
      if (i % 3 === 0) g.sample(g.scale, 8 * g.scale * g.scale, 2)
      g.frame({ budgetMs: own * refresh, intervalMs: Math.ceil(floorMs / refresh) * refresh, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: refresh, slowestMs: quality * refresh })
    }
    return g
  }
  // [from Hz, own, Quality's, floor ms] -> [to Hz, own, Quality's, the refreshes a frame the lock is fitted to there]
  const MOVES = [
    [[60, 1, 2, 22], [144, 2, 4, 4]], // 33.3 ms is 4.8 refreshes of 144 Hz: Quality's lock there (36), not 5 refreshes (28.8)
    [[60, 1, 2, 22], [165, 3, 5, 5]], // 33 on 165 Hz, not 6 refreshes (27.5)
    [[60, 1, 2, 22], [120, 2, 4, 4]],
    [[60, 1, 2, 22], [240, 4, 8, 8]],
    [[165, 3, 5, 22], [60, 1, 2, 2]], // 24.2 ms (41.25) is 1.45 refreshes of 60 Hz: 30, where it had lost the lock
    [[144, 2, 4, 20], [60, 1, 2, 2]],
    [[120, 2, 4, 21], [165, 3, 5, 4]], // 25 ms is 4.1 refreshes of 165 Hz: 41.25, not 33
    [[120, 2, 4, 21], [60, 1, 2, 2]],
  ]
  const said = []
  for (const [[hz, own, quality, floorMs], [to, toOwn, toQuality, want]] of MOVES) {
    const g = locked(hz, own, quality, floorMs), was = g.lockMs, refresh = 1000 / to
    assert.ok(was > own * 1000 / hz, `move: locked on ${hz} Hz (${was.toFixed(1)} ms)`)
    g.frame({ budgetMs: toOwn * refresh, intervalMs: was, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: refresh, slowestMs: toQuality * refresh })
    assert.ok(Math.abs(g.lockMs / refresh - want) < 0.01 && g.given, `move: ${hz} to ${to} Hz under a lock of ${Math.round(100_000 / was) / 100} fps: fitted to ${(g.lockMs / refresh).toFixed(2)} refreshes there at the next frame (want ${want}: ${Math.round(100 * to / want) / 100} fps)`)
    assert.ok(g.lockMs <= toQuality * refresh + 0.01, `move: ${hz} to ${to} Hz: never a longer frame than Quality's lock`)
    said.push(`${hz} to ${to} Hz: ${Math.round(100_000 / was) / 100} to ${Math.round(100 * to / want) / 100}`)
  }
  // The refresh as it is measured wanders by a hundredth: no move, and nothing changes.
  const still = locked(60, 1, 2, 22), had = still.lockMs
  still.frame({ budgetMs: B60 * 1.01, intervalMs: had, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: B60 * 1.01, slowestMs: 2 * B60 * 1.01 })
  assert.equal(still.lockMs, had, 'move: a refresh measured a hundredth off moves nothing')
  // Another rate within Performance on the same display (120 Hz: 60 to every refresh): the floor's verdict was for
  // another frame, so the lock is let go and the floor asked afresh (the next whole fraction under 120 is 60).
  const rate = locked(120, 2, 4, 21), R120 = 1000 / 120
  assert.ok(Math.abs(rate.lockMs - 3 * R120) < 0.01, 'rate: locked at 40 under a 60 on 120 Hz')
  rate.frame({ budgetMs: R120, intervalMs: 3 * R120, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: R120, slowestMs: 4 * R120 })
  assert.ok(rate.lockMs === 0 && !rate.given, `rate: a new frame for the mode lets the lock go (asked for ${rate.lockMs.toFixed(1)} ms)`)
  let n = 0
  for (; n < 900 && !(rate.lockMs > 0); n++) { if (n % 3 === 0) rate.sample(rate.scale, 8 * rate.scale * rate.scale, 2); rate.frame({ budgetMs: R120, intervalMs: 3 * R120, workCpuMs: 3, heldMs: 3, workMs: 3, refreshMs: R120, slowestMs: 4 * R120 }) }
  assert.ok(Math.abs(rate.lockMs - 3 * R120) < 0.01 && n * 3 * R120 <= 3000, `rate: and the floor is asked afresh: locked at ${(1000 / rate.lockMs).toFixed(1)} fps again ${Math.round(n * 3 * R120)} ms on`)
  console.log(`res-governor move (fps the lock is fitted to at the next frame): ${said.join(' · ')}; a new rate on the same display asks afresh`)
}

// #2855. Two expensive draws can end before the governor even sees them. Charge the step only
// for the drop across the switch. Feedback depends on the picture actually drawn at the origin.
{
  const detail = QUALITY_STEPS.indexOf('coarseDetail'), mask = 1 << detail
  const range = { min: 0.7, quality: 0.7, max: 0.7, stepMask: mask }
  const frame = { budgetMs: 12.14, intervalMs: 12.14, workCpuMs: 7, heldMs: 7, workMs: 7, refreshMs: 6.07, slowestMs: 30.35, asked: true }
  const runDelayed = (delay, { start = 9.5, enabled = 9.5, pulse = 14.521, low = -1, spike = false, gap = 0,
    legacy = false, alter, feed, stepMask = mask, reset, arriving = false, partial = false } = {}) => {
    const g = createGovernor({ ...range, stepMask }), drawn = [], moves = []
    for (let i = 0; i < 160; i++) {
      const origin = i - delay, since = i - (9 + delay)
      if (since === 1) reset?.(g)
      if (origin >= 0 && !(origin >= 9 + delay && since <= gap)) {
        const cost = drawn[origin]
        const args = [0.7, 0.7 * cost, 0, cost, legacy ? undefined : delay]
        if (since === 1 && partial) args.length = 3
        alter?.(args, since)
        g.sample(...args)
        feed?.sample(...args)
      }
      const prior = g.shed
      g.frame(arriving && since === 1 ? { ...frame, arriving: true } : frame)
      feed?.frame(frame, g.scale, g.shed, g.lockMs)
      if (g.shed !== prior) moves.push([i, g.shed])
      assert.equal(g.scale, 0.7)
      assert.equal(g.lockMs, 0)
      const on = i < 8 ? start : i === low ? 9.5 : i < 10 ? pulse : enabled
      drawn.push(g.shed && !(spike && since === 0) ? 9.5 : on)
    }
    return moves
  }
  for (const delay of [2, 3, 4, 5]) {
    const first = 9 + delay, hold = [[first, detail + 1]]
    const free = delay === 2 ? hold : [...hold, [63 + delay, 0]]
    assert.deepEqual(runDelayed(delay), free, `pre-step recovery at delay ${delay}`)
    assert.deepEqual(runDelayed(delay, { legacy: true }), hold)
    // At delay two a lone cheap old draw and a free step give exactly the same readings.
    // A 10.9 ms enabled tail also cannot fit the 10.319 ms aim despite the real fall from the pulse.
    for (const control of [
      { enabled: 14.521 }, { enabled: 12, pulse: 12 }, { enabled: 14.521, low: first - 1 },
      { enabled: 14.521, low: 10 }, { enabled: 12.2 }, { enabled: 12.2, spike: true },
      { enabled: 10.9 }, { enabled: 10.9, spike: true }, { enabled: 10.5 }, { enabled: 10.7 },
      { start: 11.1, enabled: 14.521, low: first - 1 },
    ]) assert.deepEqual(runDelayed(delay, control), hold, `costly trial at delay ${delay}: ${JSON.stringify(control)}`)
    // With no new readings the measurement must not open a restore or delay another urgent shed.
    assert.deepEqual(runDelayed(delay, { gap: 65 }), hold)
    assert.deepEqual(runDelayed(delay, { enabled: 14.521, gap: 65 }), hold)
    const lights = QUALITY_STEPS.indexOf('lightsBudget')
    assert.deepEqual(runDelayed(delay, {
      stepMask: mask | (1 << lights), enabled: 14.521, gap: 65,
    }).slice(0, 2), [[first, lights + 1], [first + 8, detail + 1]])
  }
  const hold = [[13, detail + 1]]
  assert.deepEqual(runDelayed(4, { gap: 8 }), [...hold, [72, 0]], 'resume learning after two fresh post-switch draws')
  assert.deepEqual(runDelayed(4, { gap: Infinity }), hold, 'no new readings through stale fallback')
  for (const age of [undefined, 0, -1, NaN, 1.5, 99]) {
    assert.deepEqual(runDelayed(4, { alter(args, since) { if (since === 1) args[4] = age } }), hold, `age ${age}`)
  }
  for (const age of [5, 6]) { // duplicate first new origin, or old after new
    assert.deepEqual(runDelayed(4, { alter(args, since) { if (since === 5) args[4] = age } }), hold)
  }
  assert.deepEqual(runDelayed(4, { alter(args, since) { if (since === 1) args[0] = 0.75 } }), hold)
  for (const options of [
    { partial: true }, { arriving: true }, { reset: g => g.resetCostOrigin() },
    { reset(g) { g.setRange({ ...range, min: 0.8, max: 0.8 }); g.setRange(range) } },
    { reset(g) { g.setRange({ ...range, stepMask: 0 }); g.setRange(range) } },
    { reset(g) { g.setRole('guard'); g.setRole('drive') } },
    { reset(g) { g.pin(0.7); g.unpin() } },
  ]) assert.deepEqual(runDelayed(4, options), runDelayed(4, { ...options, legacy: true }))

  // Replay through the same named fields as --replay, including a wrapped ring and a legacy file.
  const feed = createGovernorFeed(160)
  feed.frame(frame, 0.7, 0, 0)
  runDelayed(4, { feed })
  const rows = feed.rows()
  assert.equal(rows.length, 160)
  assert.equal(GOVERNOR_FEED_FIELDS[17], 'sampleAge')
  const at = Object.fromEntries(GOVERNOR_FEED_FIELDS.map((name, i) => [name, i]))
  const legacyAt = Object.fromEntries(GOVERNOR_FEED_FIELDS.slice(0, 17).map((name, i) => [name, i]))
  const tagged = createGovernor(range), legacy = createGovernor(range)
  for (const row of rows) {
    replayFrame(tagged, at, row)
    replayFrame(legacy, legacyAt, row.slice(0, 17))
    assert.deepEqual([tagged.scale, tagged.shed, tagged.lockMs], row.slice(13, 16))
  }
  assert.equal(tagged.shed, 0)
  assert.equal(legacy.shed, detail + 1)
  console.log('res-governor delayed costs: 3 supported restores, ambiguous pair held, 0/44 costly trials, tagged and legacy replay')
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
    // Use the actual clock callbacks with deferred maps. begin() sees the preceding decision,
    // and the callback sees a later one. Only the post-steer serial belongs to these passes.
    const { createGpuTimes } = await import('../places/sf/main/frame-gpu-times.ts')
    const { readFileSync } = await import('node:fs')
    const loop = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
    const steer = loop.indexOf('steer(budget, ticks.gap')
    const capture = loop.indexOf('prepared.costOrigin = pacing.governor.turn')
    assert.ok(steer > loop.indexOf('frameCost?.begin(') && capture > steer && capture < loop.indexOf('pacing.worked('))
    assert.ok(loop.includes('frameCost?.resolve(encoder, getScale(), costOrigin)') && loop.includes('frameCost.resolve(readback, getScale(), costOrigin)'))
    const seen = [], releases = [], faults = []
    const feed = createGovernorFeed(3), governor = createGovernor(RANGE)
    const sample = governor.sample
    governor.sample = (...args) => { seen.push(args); sample(...args) }
    const frame = { budgetMs: 12, intervalMs: 12, workCpuMs: 1 }
    const advance = () => {
      governor.frame(frame)
      feed.frame(frame, governor.scale, governor.shed, governor.lockMs)
      return feed.rows().at(-1)
    }
    const delayed = {
      ...device,
      createBuffer(d) {
        const buf = device.createBuffer(d)
        buf.mapAsync = () => new Promise(resolve => releases.push(words => { stamps.set(buf.from, words); resolve() }))
        return buf
      },
    }
    const deps = {
      gpu: { adapter: { info: { vendor: 'nvidia' } }, faults, canTime: true }, device: delayed, pacing: { governor, feed },
      clocked: true, query: new URLSearchParams(), report: { notes: [] }, isLost: () => false, getSceneRenderer: () => ({}), fixedGpuMs: () => 1,
    }
    const context = { deps, clock: { read: {} }, sunRoom: {}, onReadbackDone() {} }
    const times = createGpuTimes(context), reader = times.frameCost
    const words = new BigUint64Array(18)
    words.set([100n, 1_000_100n])
    times.sample.scale = 0.5
    times.readbackOptions.onWords(words)
    assert.equal(seen.length, 0, 'march clock seeds only the split when whole timing is active')
    const draw = (ui, missed = false, offset = 0) => {
      assert.ok(reader.begin(false))
      advance()
      const origin = governor.turn + offset
      const encoder = delayed.createCommandEncoder()
      encoder.beginComputePass()
      if (missed) encoder.beginComputePass({ timestampWrites: {} })
      if (ui) delayed.createCommandEncoder().beginRenderPass({})
      reader.resolve(ui ? delayed.createCommandEncoder() : encoder, ui ? 0.5 : 0.75, origin)
      reader.submitted()
    }
    const finish = async (index, ...ms) => {
      releases.splice(index, 1)[0](ms.map(t => BigInt(t * 1e6)))
      await new Promise(resolve => setImmediate(resolve))
    }
    draw(false); draw(true); advance()
    await finish(0, 1, 4)
    assert.deepEqual(seen.at(-1), [0.75, 2.25, 0, 3, 3])
    const row = advance()
    assert.deepEqual(row.slice(9, 13), seen.at(-1).slice(0, 4))
    assert.equal(row[17], 3)
    await finish(0, 5, 7, 8, 11)
    assert.deepEqual(seen.at(-1), [0.5, 1, 0, 5, 3])
    assert.equal(advance()[17], 3)
    assert.equal(advance()[17], 0, 'an empty row never repeats the previous age')
    draw(false, true); await finish(0, 12, 15)
    assert.equal(advance()[17], 0, 'a pass with its own stamps leaves the sum incomplete')
    draw(true); await finish(0, 16, 17, 0, 0)
    assert.equal(advance()[17], 0, 'missing pair')
    draw(true); await finish(0, 18, 22, 19, 23)
    assert.equal(advance()[17], 0, 'overlap')
    draw(false, false, 1); await finish(0, 24, 26)
    assert.equal(advance()[17], 0, 'future decision')
    draw(false); draw(true)
    await finish(1, 31, 32, 33, 34)
    assert.equal(advance()[17], 1)
    const count = seen.length
    await finish(0, 27, 29)
    assert.equal(seen.length, count, 'a reversed completion does not replace a newer sum')
    draw(false)
    deps.pacing.governor = { turn: governor.turn, sample: (...args) => seen.push(args) }
    await finish(0, 35, 36)
    assert.equal(seen.at(-1)[4], 0, 'a replacement governor has a different serial sequence')
    reader.destroy()
    deps.query.set('framecost', '0')
    const partial = createGpuTimes(context)
    partial.sample.scale = 0.5
    partial.readbackOptions.onWords(words)
    assert.deepEqual(seen.at(-1), [0.5, 1, 1])
    assert.equal(advance()[17], 0)
    assert.deepEqual(faults, [])
    begun.length = 0

    const { createFrameCost, passesInOrder } = await import('../../../engine/page/gpu-frame-cost.ts')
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
    // A city frame with smoke and debris used to lose every pass after the 96th.
    // Occupy all four readers before the microtasks can release them.
    for (let f = 0; f < 4; f++) {
      assert.equal(cost.begin(false), true)
      const e = device.createCommandEncoder()
      for (let i = 0; i < 128; i++) e.beginComputePass()
      assert.equal(begun.at(-1)?.endOfPassWriteIndex, 255, 'frame cost: stamp the tail of a demolition frame')
      const base = t0 + ms(10 + f * 5)
      stamps.set(begun.at(-1).querySet, Array.from({ length: 256 }, (_, i) => base + ms(i / 100)))
      cost.resolve(e, 1); cost.submitted()
    }
    assert.equal(cost.begin(false), false, 'frame cost: no reader available')
    await settle()
    assert.equal(cost.passes, 128)
    assert.equal(cost.sumMs, 1.28)
    assert.equal(cost.begin(false), true)
    const crowded = device.createCommandEncoder(), cap = cost.state(B60).capacity
    crowded.beginComputePass(Object.freeze({ label: 'immutable' }))
    for (let i = 0; i < cap + 3; i++) crowded.beginComputePass()
    assert.equal(begun.at(-4)?.endOfPassWriteIndex, cap * 2 - 1)
    assert.equal(begun.at(-3), null)
    cost.resolve(crowded, 1); cost.submitted()
    await settle()
    const coverage = cost.state(B60)
    assert.equal(coverage.missed, 6)
    assert.deepEqual(coverage.misses, { overflow: 3, owned: 1, immutable: 1, outside: 1 })
    assert.equal(coverage.peakPasses, cap + 4)
    assert.equal(coverage.busyFrames, 1)
    assert.equal(coverage.skippedFrames, 1)
    assert.equal(coverage.overflowFrames, 1)
    assert.equal(coverage.invalidStamps, 1, 'stale reads are separate from passes that never got a query')
    assert.equal(got.length, 5, 'overflow never feeds a truncated total to the governor')
    // A covered loader turn can prepare uploads but skip the draw and its resolve.
    assert.equal(cost.begin(false), true)
    const loading = device.createCommandEncoder()
    for (let i = 0; i < cap + 8; i++) loading.beginComputePass()
    assert.equal(cost.begin(true), false)
    const covered = cost.state(B60)
    assert.equal(covered.misses.overflow, 11)
    assert.equal(covered.overflowFrames, 1, 'a skipped turn is not a drawn frame')
    assert.deepEqual(covered.unresolved, { windows: 1, peakPasses: cap + 8, overflow: 8 })
    assert.equal(covered.peakPasses, cap + 4)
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

// ── 31 to 35 (#1598): Crisp Resolution First (default `shedFirst: true`) ─────────────────────────────────────────
// 31. Whole cost, moderate GPU overload: sheds optional passes FIRST and holds 1.00x native without lowering scale,
//     then cleanly restores all shed passes when headroom returns.
{
  const CRISP_DESK = { min: 0.8, driveMin: 0.8, max: 1.0, quality: 0.85 }
  // 18.5 ms at 1.0 with shed=0, each step saves 1.4 ms (4 steps -> 12.9 ms <= 14.17 ms aim); cheap again after frame 900.
  const moderate = (i, s, shed) => ({
    ms: (i >= 180 && i < 900 ? 6.5 + 12 * s * s : 3 + 6 * s * s) - (i >= 180 && i < 900 ? 1.4 : 0.3) * shed,
    scaled: (i >= 180 && i < 900 ? 12 : 6) * s * s,
  })
  const a = play({ frames: 2400, gpu: moderate, range: CRISP_DESK, start: 1.0, config: { shedFirst: true } })
  assert.equal(GOVERNOR_DEFAULTS.shedFirst, true, 'Crisp Resolution First (`shedFirst: true`) is the default')
  assert.equal(Math.min(...a.scales), 1.0, `crisp-first moderate: scale never drops below 1.0 when passes cover the budget (min ${Math.min(...a.scales)})`)
  assert.ok(Math.max(...a.sheds.slice(180, 900)) >= 3 && Math.max(...a.sheds.slice(180, 900)) < QUALITY_STEPS.length,
    `crisp-first moderate: sheds only the needed passes (${Math.max(...a.sheds.slice(180, 900))} of ${QUALITY_STEPS.length})`)
  assert.equal(a.sheds[2399], 0, `crisp-first moderate: restores all shed passes when headroom returns (got ${a.sheds[2399]})`)
  assert.equal(shareOf(a.costs, 300, 900, (c) => c > B60), 0, 'crisp-first moderate: holds 60 fps after shedding')
  // Control: legacy `shedFirst: false` drops scale instead of shedding passes first.
  const legacy = play({ frames: 2400, gpu: moderate, range: CRISP_DESK, start: 1.0, config: { shedFirst: false } })
  assert.ok(Math.min(...legacy.scales) < 1.0, `crisp-first control: legacy mode lowers scale (${Math.min(...legacy.scales)})`)
  console.log(`res-governor #1598 moderate: held 1.00x native via ${Math.max(...a.sheds.slice(180, 900))} shed passes, recovered to 0 (legacy dropped to ${Math.min(...legacy.scales)})`)
}

// 32. Whole cost, heavy GPU overload: sheds all passes FIRST while holding 1.0, then clamps scale at crisp 0.80 floor
//     (never 0.50), and recovers scale to 1.0 FIRST before restoring shed passes cleanly.
{
  const CRISP_DESK = { min: 0.8, driveMin: 0.8, max: 1.0, quality: 0.85 }
  const heavy = (i, s, shed) => ({
    ms: (i >= 180 && i < 780 ? 5.5 + 16 * s * s : 3 + 6 * s * s) - (i >= 180 && i < 780 ? 0.45 : 0.2) * shed,
    scaled: (i >= 180 && i < 780 ? 16 : 6) * s * s,
  })
  const a = play({ frames: 2400, gpu: heavy, range: CRISP_DESK, start: 1.0, config: { shedFirst: true } })
  const firstScaleDrop = firstAt(180, 780, (i) => a.scales[i] < 1.0 - 1e-6)
  assert.ok(Number.isFinite(firstScaleDrop), 'crisp-first heavy: eventually lowers scale after all passes are shed')
  assert.equal(a.sheds[180 + firstScaleDrop], QUALITY_STEPS.length,
    `crisp-first heavy: all ${QUALITY_STEPS.length} passes shed BEFORE first scale drop (had ${a.sheds[180 + firstScaleDrop]})`)
  assert.ok(Math.min(...a.scales) >= 0.8 - 1e-6, `crisp-first heavy: scale clamped >= 0.80 (saw ${Math.min(...a.scales)})`)
  // Recovery: scale returns to 1.0 BEFORE shed drops below QUALITY_STEPS.length.
  const firstRestore = firstAt(780, 2400, (i) => a.sheds[i] < QUALITY_STEPS.length)
  assert.ok(Number.isFinite(firstRestore), 'crisp-first heavy: restores shed passes after load clears')
  assert.ok(a.scales[780 + firstRestore] >= 1.0 - 1e-6,
    `crisp-first heavy: resolution recovers to 1.0 FIRST before restoring passes (scale=${a.scales[780 + firstRestore]})`)
  assert.equal(a.scales[2399], 1.0)
  assert.equal(a.sheds[2399], 0, `crisp-first heavy: cleanly recovers to shed=0 (got ${a.sheds[2399]})`)
  console.log(`res-governor #1598 heavy: shed all passes at 1.00x then clamped to ${Math.min(...a.scales)}, recovered 1.00x first then shed=0`)
}

// 32b (#2590). A fast frame (82 on a 165 Hz display) has a lower floor of its own (`fastMin`), and the resolution goes
//     to it before a step is shed whose loss is plainly seen; those come back before the resolution does. The same
//     range at 55 keeps its floor and the order above.
{
  const ULTRA = { min: 0.85, driveMin: 0.85, max: 1.0, quality: 0.85, fastMin: 0.7 }
  const R165 = 1000 / 165, SEEN = QUALITY_STEPS.indexOf('restirOff')
  // Clay St at the wheel (#2590): 4.2 ms and 11 ms by the pixels; a step saves a tenth of a millisecond until the lights go.
  const drive = (i, s, shed) => ({ ms: 4.2 + (i < 1500 ? 11 : 5) * s * s - 0.1 * Math.min(shed, SEEN) - 0.8 * Math.max(0, shed - SEEN), scaled: (i < 1500 ? 11 : 5) * s * s })
  const at = (refreshes, range = ULTRA, more = {}) => play({ frames: 3000, gpu: drive, range, start: 1.0, budget: refreshes * R165, refresh: R165, asked: true, config: { shedFirst: true }, ...more })
  const fast = at(2), order = fast.scales.findIndex((s) => s < 0.85 - 1e-6)
  assert.ok(order > 0 && fast.scales[order] >= 0.7 - 1e-6, `fast frame: the resolution goes under 0.85 and no lower than 0.7 (${Math.min(...fast.scales)})`)
  assert.ok(Math.max(...fast.sheds.slice(0, 1500)) <= SEEN, `fast frame: no step that is plainly seen is shed while the resolution can go (${Math.max(...fast.sheds.slice(0, 1500))} of ${SEEN})`)
  assert.equal(shareOf(fast.costs, 400, 1500, (c) => c > 2 * R165), 0, 'fast frame: and 82 holds')
  assert.equal(fast.scales[2999], 1, `fast frame: the resolution is back when the load has gone (${fast.scales[2999]})`)
  const slow = at(3), wide = at(2, { ...ULTRA, fastMin: undefined })
  assert.ok(Math.min(...slow.scales) >= 0.85 - 1e-6, `at 55 the floor stays (${Math.min(...slow.scales)})`)
  assert.ok(Math.max(...wide.sheds.slice(0, 1500)) > SEEN, `fast frame control: without the lower floor the lights go (${Math.max(...wide.sheds.slice(0, 1500))})`)
  // A dearer view yet: at the floor the seen steps go too, and are the first to come back.
  const dear = play({ frames: 3000, gpu: (i, s, shed) => { const d = drive(i, s, shed); return i < 1500 ? { ms: d.ms + 3, scaled: d.scaled } : d }, range: ULTRA, start: 1.0, budget: 2 * R165, refresh: R165, asked: true, config: { shedFirst: true } })
  const seen = dear.sheds.findIndex((n) => n > SEEN), back = dear.sheds.findIndex((n, i) => i > 1500 && n <= SEEN), up = dear.scales.findIndex((s, i) => i > 1500 && s > 0.7 + 1e-6)
  assert.ok(seen > 0 && dear.scales[seen] <= 0.7 + 1e-6, `fast frame: the seen steps go at the floor alone (scale ${dear.scales[seen]})`)
  assert.ok(back > 0 && up >= back, `fast frame: and come back before the resolution (steps at ${back}, resolution at ${up})`)
  // A limit taken off: the picture is brought up to the ordinary floor at once.
  const g = createGovernor(ULTRA)
  g.setRole('drive')
  for (let i = 0; i < 600; i++) { g.sample(g.scale, 16 * g.scale ** 2, 5, 5 + 16 * g.scale ** 2); g.frame({ budgetMs: 2 * R165, intervalMs: 2 * R165, workCpuMs: 4, refreshMs: R165, asked: true }) }
  assert.ok(g.scale < 0.85 && g.floor === 0.7, `fast frame: under the limit the scale is ${g.scale}`)
  g.frame({ budgetMs: 3 * R165, intervalMs: 3 * R165, workCpuMs: 4, refreshMs: R165, asked: true })
  assert.ok(g.scale >= 0.85 && g.floor === 0.85, `fast frame: the limit gone, the floor is back at once (${g.scale})`)
  // Performance's own lock is as fast on some displays (72 on 144 Hz, 75 on 75 Hz), and nobody asked for it: its floor stays.
  for (const [hz, n] of [[144, 2], [75, 1]]) {
    const own = play({ frames: 1500, gpu: drive, range: ULTRA, start: 1.0, budget: n * 1000 / hz, refresh: 1000 / hz, config: { shedFirst: true } })
    assert.ok(Math.min(...own.scales) >= 0.85 - 1e-6 && own.g.floor === 0.85, `Performance on ${hz} Hz keeps its floor (${Math.min(...own.scales)})`)
  }
  // A graphics card that says nothing of its frames: the same order, both ways, by the frames' intervals alone.
  const blind = at(2, ULTRA, { frames: 9000, kind: 'none', gpu: (i, s, shed) => drive(i < 4500 ? 0 : 1500, s, shed) })
  const first = blind.scales.findIndex((s) => s < 0.85 - 1e-6), worst = Math.max(...blind.sheds.slice(0, first + 1))
  assert.ok(first > 0 && worst <= SEEN, `without a clock: the resolution goes under 0.85 before a step that is seen is shed (${worst} of ${SEEN} at frame ${first})`)
  for (let i = 1; i < 9000; i++) if (blind.sheds[i] > SEEN && blind.sheds[i - 1] <= SEEN) assert.ok(blind.scales[i - 1] <= 0.7 + 1e-6, `without a clock: a seen step goes at the floor alone (frame ${i}, scale ${blind.scales[i - 1]})`)
  assert.equal(blind.scales[8999], 1, `without a clock: the resolution is back when the load has gone (${blind.scales[8999]}, ${blind.sheds[8999]} steps shed)`)
  console.log(`res-governor #2590 fast frame: ${Math.min(...fast.scales.slice(0, 1500))}x with ${Math.max(...fast.sheds.slice(0, 1500))} steps shed at 82 (${Math.min(...wide.scales.slice(0, 1500))}x with ${Math.max(...wide.sheds.slice(0, 1500))} without the lower floor); ${Math.min(...slow.scales)}x at 55`)
}

// 33. `stepMask` skips no-op steps (`med` tier `0b0011000` and `min` tier `0`).
{
  const MED_MASK = (1 << QUALITY_STEPS.indexOf('sunTilesHalfShare')) | (1 << QUALITY_STEPS.indexOf('lightsBudget'))
  const CRISP_MED = { min: 0.8, driveMin: 0.8, max: 1.0, quality: 0.85, stepMask: MED_MASK }
  const heavy = (i, s, shed) => ({
    ms: (i >= 120 && i < 600 ? 6 + 18 * s * s : 3 + 5 * s * s) - (shed > 3 ? 0.8 : 0) - (shed > 4 ? 0.8 : 0),
    scaled: (i >= 120 && i < 600 ? 18 : 5) * s * s,
  })
  const a = play({ frames: 1800, gpu: heavy, range: CRISP_MED, start: 1.0, config: { shedFirst: true } })
  const transitions = []
  for (let i = 1; i < a.sheds.length; i++) if (a.sheds[i] !== a.sheds[i - 1]) transitions.push(a.sheds[i])
  assert.deepEqual(transitions, [4, 5, 4, 0], `stepMask med: skips GI/fog no-ops cleanly (got ${transitions.join(',')})`)
  assert.ok(Math.min(...a.scales) >= 0.8 - 1e-6)
  // `min` tier (`stepMask = 0`): never wastes frames shedding no-op steps.
  const CRISP_MIN = { min: 0.8, driveMin: 0.8, max: 1.0, quality: 0.8, stepMask: 0 }
  const b = play({ frames: 600, gpu: heavy, range: CRISP_MIN, start: 1.0, config: { shedFirst: true } })
  assert.equal(Math.max(...b.sheds), 0, 'stepMask=0 never sheds no-op passes')
  assert.equal(Math.min(...b.scales), 0.8, 'stepMask=0 scales straight to crisp 0.80 floor')
  console.log(`res-governor #1598 stepMask: med transitions [${transitions.join(',')}], min shed=0 floor=0.80`)
}

// 34. Unclocked 3x DPR phone (`med` tier, crisp floor 0.95 -> ~1.30-1.44M px) under 20 fps load, then recovery.
{
  const MED_MASK = (1 << QUALITY_STEPS.indexOf('sunTilesHalfShare')) | (1 << QUALITY_STEPS.indexOf('lightsBudget'))
  const PHONE_CRISP = { min: 0.95, driveMin: 0.95, max: 1.0, quality: 1.0, stepMask: MED_MASK }
  const gpu = (i, s) => ({ ms: i < 420 ? 45 : 10 * s * s, scaled: 10 * s * s })
  const a = play({ frames: 1800, gpu, kind: 'none', range: PHONE_CRISP, start: 1.0, config: { shedFirst: true } })
  const firstDrop = firstAt(0, 420, (i) => a.scales[i] < 1.0 - 1e-6)
  assert.ok(Number.isFinite(firstDrop), 'phone crisp-first: scales down to 0.95 after active passes are shed')
  assert.equal(a.sheds[firstDrop], 5, `phone crisp-first: both active med passes shed BEFORE scale drop (shed=${a.sheds[firstDrop]})`)
  assert.ok(Math.min(...a.scales) >= 0.95 - 1e-6, `phone crisp-first: never drops below 0.95 floor (saw ${Math.min(...a.scales)})`)
  assert.equal(a.scales[1799], 1.0, `phone crisp-first: recovers to 1.00 (got ${a.scales[1799]})`)
  assert.equal(a.sheds[1799], 0, `phone crisp-first: recovers to shed=0 (got ${a.sheds[1799]})`)
  console.log(`res-governor #1598 phone: shed [0->4->5] first, clamped at ${Math.min(...a.scales)} (never 0.50), recovered to 1.00/0`)
}

// 35. Hysteresis & stability under `shedFirst: true`: oscillation bait + partial-clock 3-6% stray late frames.
{
  const CRISP_DESK = { min: 0.8, driveMin: 0.8, max: 1.0, quality: 0.85 }
  const bait = run({ frames: 2400, range: CRISP_DESK, load: (i) => ({ k: Math.floor(i / 20) % 2 ? 18 : 9 }), config: { shedFirst: true } })
  assert.ok(changesIn(bait.scales, 300, 2400) <= 2, `crisp-first bait: <= 2 scale changes (got ${changesIn(bait.scales, 300, 2400)})`)
  let shedFlips = 0
  for (let i = 301; i < 2400; i++) if (bait.sheds[i] !== bait.sheds[i - 1]) shedFlips++
  assert.ok(shedFlips <= 2, `crisp-first bait: <= 2 shed transitions after settling (got ${shedFlips})`)
  const nearCrisp = (p) => (i, s, shed) => ({ ms: 12 + 14 * (s * s - 0.64) - 0.1 * shed + (chance(i) < p ? 6 : 0), scaled: 14 * s * s })
  for (const p of [0.03, 0.05, 0.06]) {
    const stray = play({ frames: 6000, gpu: nearCrisp(p), kind: 'partial', seen: () => 0.25, range: CRISP_DESK, start: 0.85, slowest: 2 * B60, config: { shedFirst: true } })
    assert.ok(lockedAt(stray) < 0, `crisp-first stray ${Math.round(p * 100)}%: takes no lock`)
    assert.equal(shareOf(stray.sheds, 0, 6000, (n) => n === QUALITY_STEPS.length), 0, `crisp-first stray ${Math.round(p * 100)}%: never sheds all steps`)
  }
  // Partial-clock sustained 1-in-8 (12.5%, inside the 10-15% band): must shed optional passes first instead of stalling at 1.0/0.
  const oneInEight = play({
    frames: 3000,
    gpu: (i, s) => ({ ms: i % 8 === 0 ? 22 : 12 * s * s, scaled: 12 * s * s }),
    kind: 'partial',
    seen: () => 0.25,
    range: CRISP_DESK,
    start: 1.0,
    slowest: 2 * B60,
    config: { shedFirst: true },
  })
  assert.ok(Math.max(...oneInEight.sheds) > 0, `crisp-first partial-clock 12.5% sustained: sheds optional passes instead of stalling (maxShed=${Math.max(...oneInEight.sheds)}, endScale=${oneInEight.scales[2999]})`)
  console.log(`res-governor #1598 hysteresis: bait ${changesIn(bait.scales, 300, 2400)} scale changes / ${shedFlips} shed flips; partial-clock 3-6% strays 0% all-shed; 12.5% maxShed=${Math.max(...oneInEight.sheds)} endScale=${oneInEight.scales[2999]}`)
}

// 36. Emergency over-budget escape (#1704): an unclocked iPad Pro M2 stuck at 9-14 fps after shedding all active passes
//     at crisp floor 0.90 escapes down to emergencyMin (0.55) to restore playable FPS, then climbs cleanly back to
//     crisp 0.90 -> 1.00 and restores passes when headroom returns. Healthy 30 fps and CPU-bound frames NEVER escape.
{
  const MED_MASK = (1 << QUALITY_STEPS.indexOf('sunTilesHalfShare')) | (1 << QUALITY_STEPS.indexOf('lightsBudget'))
  const IPAD_ULTRA = { min: 0.9, driveMin: 0.9, emergencyMin: 0.55, max: 1.0, quality: 1.0, stepMask: MED_MASK }

  // 36a. Severe GPU overload (77 ms / 13 fps at 0.90x -> 36 ms / 28 fps at 0.55x), then recovery (12 ms at 1.00x).
  {
    const g = createGovernor(IPAD_ULTRA, { shedFirst: true })
    assert.equal(g.floor, 0.9)
    assert.equal(g.crispFloor, 0.9)
    assert.equal(g.emergency, false)
    let shedExhaustedAtCrisp = false
    let enteredEmergencyAt = -1
    let minScale = 1.0
    let escapedMs = 999
    // Phase 1: 180 frames of severe GPU overload (~10 seconds of real play at 13-28 fps)
    for (let i = 0; i < 180; i++) {
      const s = g.scale
      const ms = 12 + 80 * s * s - (g.shed > 3 ? 1.5 : 0) - (g.shed > 4 ? 1.5 : 0)
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
      if (g.shed === 5 && g.scale >= 0.9 - 1e-6 && !g.emergency) shedExhaustedAtCrisp = true
      if (g.emergency && enteredEmergencyAt < 0) enteredEmergencyAt = i
      minScale = Math.min(minScale, g.scale)
      if (i >= 140) escapedMs = Math.min(escapedMs, ms)
    }
    assert.equal(shedExhaustedAtCrisp, true, 'iPad #1704: exhausts active quality steps at crisp floor 0.90 BEFORE emergency escape')
    assert.ok(enteredEmergencyAt >= 0, 'iPad #1704: engages emergency escape after sustained <24 fps overload at crisp floor')
    assert.equal(g.emergency, true, 'iPad #1704: governor.emergency is true during severe overload')
    assert.equal(g.floor, 0.9, `iPad #1704: governor.floor stays at crispFloor 0.90 so auto-settler stays active (got ${g.floor})`)
    assert.equal(g.activeFloor, 0.55, `iPad #1704: activeFloor unlocks to emergencyMin 0.55 (got ${g.activeFloor})`)
    assert.ok(minScale <= 0.65, `iPad #1704: scale drops well below 0.90 lock to restore playability (saw minScale=${minScale})`)
    assert.ok(escapedMs < 45, `iPad #1704: frame time improves from ~77 ms into playable range (saw ${escapedMs.toFixed(1)} ms)`)

    // Control: without emergencyMin, the exact same workload stays deadlocked at 0.90 / 77 ms.
    const lockedGov = createGovernor({ min: 0.9, driveMin: 0.9, max: 1.0, quality: 1.0, stepMask: MED_MASK }, { shedFirst: true })
    for (let i = 0; i < 180; i++) {
      const s = lockedGov.scale
      const ms = 12 + 80 * s * s - (lockedGov.shed > 3 ? 1.5 : 0) - (lockedGov.shed > 4 ? 1.5 : 0)
      lockedGov.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(lockedGov.scale, 0.9, 'control without emergencyMin stays pinned at 0.90')
    assert.equal(lockedGov.emergency, false)

    // Phase 2: load clears (10 ms at 1.00x) -> climbs smoothly back above 0.90, exits emergency, restores 1.00 & shed=0.
    for (let i = 0; i < 1200; i++) {
      const s = g.scale
      const ms = Math.max(B60, 4 + 8 * s * s)
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(g.emergency, false, 'iPad #1704: exits emergency mode once scale recovers and holds above crispFloor')
    assert.equal(g.floor, 0.9, `iPad #1704: crisp floor 0.90 restored after recovery (got ${g.floor})`)
    assert.equal(g.activeFloor, 0.9, `iPad #1704: activeFloor restored to 0.90 after recovery (got ${g.activeFloor})`)
    assert.equal(g.scale, 1.0, `iPad #1704: recovers all the way to 1.00 (got ${g.scale})`)
    assert.equal(g.shed, 0, `iPad #1704: restores all shed passes to 0 (got ${g.shed})`)
    console.log(`res-governor #1704 iPad escape: shed 0->4->5 at 0.90, escaped at frame ${enteredEmergencyAt} to ${minScale} (${escapedMs.toFixed(1)} ms vs 77 ms deadlock), recovered to 1.00/0`)
  }

  // 36b. Guards: crisp 30 fps (33.3 ms <= 41.67 ms playable floor) and CPU-bound 10 fps (workCpuMs = 50) NEVER escape.
  {
    const healthy30 = createGovernor(IPAD_ULTRA, { shedFirst: true })
    for (let i = 0; i < 400; i++) {
      healthy30.frame({ budgetMs: B60, intervalMs: 33.33, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(healthy30.emergency, false, '30 fps (33.3 ms) stays crisp and never triggers emergency escape')
    assert.ok(healthy30.scale >= 0.9 - 1e-6, `30 fps holds crisp floor 0.90 (got ${healthy30.scale})`)

    const cpuStalled = createGovernor(IPAD_ULTRA, { shedFirst: true })
    for (let i = 0; i < 200; i++) {
      cpuStalled.frame({ budgetMs: B60, intervalMs: 90, workCpuMs: 50, heldMs: 50, workMs: 50, refreshMs: B60 })
    }
    assert.equal(cpuStalled.emergency, false, 'CPU-bound 11 fps never triggers GPU emergency escape')
    assert.ok(cpuStalled.scale >= 0.9 - 1e-6, `CPU-bound frames hold crisp floor (got ${cpuStalled.scale})`)
    console.log('res-governor #1704 guards: healthy 30 fps & CPU-bound 11 fps hold crisp 0.90 floor without emergency escape')
  }

  // 36c. Whole-cost desktop emergency escape: after shedding all passes and taking 30 fps lock, severe 55 ms GPU load
  //      at 0.80x escapes to emergencyMin 0.50, then recovers back to 0.80+ and exits emergency cleanly.
  {
    const DESK_EMERG = { min: 0.8, driveMin: 0.8, emergencyMin: 0.5, max: 1.0, quality: 0.85 }
    const g = createGovernor(DESK_EMERG, { shedFirst: true })
    // Feed severe whole-cost GPU load even at 30 fps slowestMs (55 ms at 0.80x -> 24 ms at 0.50x)
    for (let i = 0; i < 600; i++) {
      const s = g.scale
      const scaled = 78 * s * s
      const fixed = 5 - 0.1 * g.shed
      const ms = fixed + scaled
      g.sample(s, scaled, fixed, ms)
      g.frame({ budgetMs: B60, intervalMs: Math.max(B60, ms), workCpuMs: 4, refreshMs: B60, slowestMs: 2 * B60 })
    }
    assert.equal(g.emergency, true, 'whole-cost severe overload engages emergency escape after 30 fps lock is exhausted')
    assert.equal(g.floor, 0.8, 'whole-cost floor stays at crispFloor 0.80 so settler remains active')
    assert.equal(g.activeFloor, 0.5)
    assert.ok(g.scale <= 0.6, `whole-cost emergency drops scale below 0.80 into playable 30 fps range (got ${g.scale})`)
    // Clear load -> returns smoothly to crisp floor and exits emergency
    for (let i = 0; i < 900; i++) {
      const s = g.scale
      const scaled = 7 * s * s
      const fixed = 2
      const ms = fixed + scaled
      g.sample(s, scaled, fixed, ms)
      g.frame({ budgetMs: B60, intervalMs: B60, workCpuMs: 4, refreshMs: B60, slowestMs: 2 * B60 })
    }
    assert.equal(g.emergency, false, 'whole-cost exits emergency once scale recovers above crispFloor 0.80')
    assert.equal(g.floor, 0.8)
    assert.equal(g.activeFloor, 0.8)
    assert.ok(g.scale >= 0.95, `whole-cost recovers scale cleanly (got ${g.scale})`)
    console.log(`res-governor #1704 whole-cost escape: unlocked 0.50 under 55 ms load, recovered to ${g.scale} (emergency=${g.emergency})`)
  }

  // 36d. Short hitch at 60 fps budget: 6 frames of 180 ms on a 34 ms/frame floor must NOT trip emergency mode.
  {
    const g = createGovernor(IPAD_ULTRA, { shedFirst: true })
    // Settle to crisp floor 0.90 with all passes shed on steady 34 ms frames
    for (let i = 0; i < 260; i++) g.frame({ budgetMs: B60, intervalMs: 34, workCpuMs: 4, refreshMs: B60 })
    assert.equal(g.emergency, false)
    assert.equal(g.scale, 0.9)
    // Inject 6-frame 180 ms hitch (1080 ms < 1500 ms dwell), followed by steady 34 ms frames
    for (let i = 0; i < 6; i++) g.frame({ budgetMs: B60, intervalMs: 180, workCpuMs: 4, refreshMs: B60 })
    for (let i = 0; i < 120; i++) g.frame({ budgetMs: B60, intervalMs: 34, workCpuMs: 4, refreshMs: B60 })
    assert.equal(g.emergency, false, '6-frame 180 ms hitch on 34 ms floor never trips emergency mode')
    assert.equal(g.scale, 0.9, `hitch holds crisp floor 0.90 (got ${g.scale})`)
  }

  // 36e. Partial recovery at 60 fps budget: temporary 75 ms spike trips emergency, then load eases to 25 ms at 0.90
  //      (still > 16.67 ms 60 fps budget, so normal climb never triggers); timed probe-back exits emergency and holds 0.90.
  {
    const g = createGovernor(IPAD_ULTRA, { shedFirst: true })
    for (let i = 0; i < 180; i++) {
      const s = g.scale
      const ms = 12 + 80 * s * s
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(g.emergency, true, 'temporary spike enters emergency mode')
    assert.ok(g.scale < 0.85, `emergency lowered scale below 0.85 (got ${g.scale})`)
    // Partial recovery: 25 ms at 0.90 (playable 40 fps, slower than 60 fps budget) for ~15 s
    for (let i = 0; i < 600; i++) {
      const s = g.scale
      const ms = 7 + 22 * s * s
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(g.emergency, false, 'partial 40 fps recovery exits emergency via timed probe-back at 60 fps budget')
    assert.equal(g.scale, 0.9, `partial recovery returns to crisp floor 0.90 (got ${g.scale})`)
  }

  // 36f. 30 fps lock threshold matches documented < 24 fps (41.67 ms): steady 44.9 ms (22.3 fps) escapes cleanly.
  {
    const B30 = 1000 / 30
    const g = createGovernor(IPAD_ULTRA, { shedFirst: true })
    for (let i = 0; i < 240; i++) {
      const s = g.scale
      const ms = 10 + 43.1 * s * s // 44.9 ms at 0.90, drops to ~23 ms at 0.55
      g.frame({ budgetMs: B30, intervalMs: ms, workCpuMs: 4, refreshMs: B60 })
    }
    assert.equal(g.emergency, true, 'steady 44.9 ms (22.3 fps) at 30 fps lock escapes below crisp floor (< 24 fps rule)')
    assert.ok(g.scale < 0.85, `30 fps lock escape lowered scale (got ${g.scale})`)
    console.log('res-governor #1704 hitch, partial-recovery probe-back & 30 fps <24 fps edge: ok')
  }
}

// ── 37. No raise soon after a drop while late frames still come (#1658: an iPhone went 0.9, 0.95, 0.9 in under half a second). ───────
{
  const PHONE_MIN = { min: 0.9, max: 1, quality: 1, stepMask: 1 << QUALITY_STEPS.indexOf('coarseDetail') }
  // The report's shape: a second with one frame in three late, then one late frame every 1.5 s until `until`, then none.
  const phone = (config, until = 40_000, total = 60_000) => {
    const g = createGovernor(PHONE_MIN, config)
    const moves = []
    let t = 0, i = 0, next = 3200
    while (t < total) {
      let ms = B60
      if (t > 2000 && t < 3200) ms = i % 3 ? B60 : 2 * B60
      else if (t >= 3200 && t < until && t >= next) { ms = 2 * B60; next = t + 1500 }
      const s = g.scale
      if (i % 3 === 0) g.sample(g.scale, 5, 1)
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 5, refreshMs: B60 })
      t += ms; i++
      if (g.scale !== s) moves.push({ at: t, from: s, to: g.scale })
    }
    return { g, moves }
  }
  // A raise undone within 5 s is a flap.
  const flaps = (moves) => moves.filter((m, n) => m.to > m.from && moves[n + 1] && moves[n + 1].to < moves[n + 1].from && moves[n + 1].at - m.at < 5000).length
  const a = phone({}), was = phone({ raiseCalmMs: 0 })
  assert.ok(flaps(was.moves) >= 1, `calm control: without the wait the scale flaps (${flaps(was.moves)})`)
  const shown = a.moves.map((m) => `${(m.at / 1000).toFixed(2)}:${m.to}`).join(' ')
  const up = a.moves.find((m) => m.to > m.from), down = a.moves.filter((m) => m.to < m.from && m.at < up.at).at(-1)
  // No raise for `raiseAnywayMs` after a drop while late frames come; then one probe, which they undo.
  assert.ok(up.at - down.at >= GOVERNOR_DEFAULTS.raiseAnywayMs - 100, `calm: the first raise is ${((up.at - down.at) / 1000).toFixed(1)} s after the drop (${shown})`)
  assert.ok(flaps(a.moves) <= 1, `calm: one probe at most is undone in this trace (${shown})`)
  assert.equal(a.g.scale, 1, 'calm: and the picture comes back once they have')
  // Late frames that never stop, for ten minutes: the one probe, which fails, and no more.
  const never = phone({}, 600_000, 600_000).moves.filter((m) => m.to > m.from)
  assert.ok(never.length <= 1, `calm: ${never.length} probes among late frames in ten minutes (${never.map((m) => (m.at / 1000).toFixed(0)).join(', ')} s)`)
  // Two seconds of overload, then one late frame every 3 s only while the optional step is on: giving the step back
  // must not hold the scale down for good.
  const stray = (config) => {
    const g = createGovernor(PHONE_MIN, config)
    let moves = 0
    const scales = []
    for (let t = 0, i = 0, next = 4000; t < 600_000; i++) {
      let ms = B60
      if (t > 2000 && t < 4000) ms = i % 3 ? B60 : 2 * B60
      else if (t >= next && g.shed === 0) { ms = 2 * B60; next = t + 3000 }
      const was = g.scale
      if (i % 3 === 0) g.sample(g.scale, 5, 1)
      g.frame({ budgetMs: B60, intervalMs: ms, workCpuMs: 5, refreshMs: B60 })
      t += ms
      if (g.scale !== was) moves++
      if (t > 420_000) scales.push(g.scale)
    }
    return { moves, share: (at) => scales.filter((v) => v >= at - 1e-6).length / scales.length, top: Math.max(...scales) }
  }
  const sWas = stray({ raiseCalmMs: 0 }), s = stray({}), shut = stray({ raiseAnywayMs: Infinity })
  assert.ok(s.share(sWas.top) >= sWas.share(sWas.top) - 0.05, `calm: beside a stray late frame the last 3 min are at ${sWas.top} or over ${(100 * s.share(sWas.top)).toFixed(0)}% of the time, ${(100 * sWas.share(sWas.top)).toFixed(0)}% without the wait`)
  assert.ok(s.moves <= sWas.moves + 2, `calm: with no more moves (${s.moves}, ${sWas.moves} without the wait)`)
  assert.equal(shut.share(sWas.top), 0, 'calm control: with no end to the wait it stays down')
  console.log(`res-governor calm: stray late frame, ${(100 * s.share(sWas.top)).toFixed(0)}% at ${sWas.top} in ${s.moves} moves (${(100 * sWas.share(sWas.top)).toFixed(0)}% in ${sWas.moves} without the wait)`)
  assert.ok(a.g.shed === 0, `calm: with the step given back (${a.g.shed} shed)`)
  console.log(`res-governor calm: ${flaps(was.moves)} flaps before, ${flaps(a.moves)} now; back at full scale ${((a.moves.at(-1).at - 40_000) / 1000).toFixed(1)} s after the late frames stop`)
}

if (failures.length) { console.log(`res-governor: ${failures.length} assertions fail`); for (const line of failures) console.log(`  ${line}`); process.exit(1) }
console.log('res-governor: PASS')
