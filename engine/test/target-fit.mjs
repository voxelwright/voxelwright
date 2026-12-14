// How often the screen targets grow when a phone is turned (#1733, engine/page/target-fit.ts).
//
//   node engine/test/target-fit.mjs
//
// The owner's iPhone (826x378 CSS at dpr 2 drawn, `med`, scale 0.59) died turned while riding. Measured in headless
// Chrome at `med` (canvas 1652x756): one turn grew every screen target twice (to 1652x1569, then 1652x1652), texture
// bytes 142 -> 335 MB. The old rule grew to this frame's size: once for every size iOS passes through while it turns,
// and again for every governor step up after it. The new one grows once, to the tier's largest scale, after the size
// holds still.
import assert from 'node:assert/strict'
import { RESIZE_SETTLE_MS, growScaleFor, planTargetFit } from '../page/target-fit.ts'
import { BUDGETS } from '../page/bay.ts'
import { NOTABLE_CRASH_EVENTS } from '../page/recorder/recovery-probe.ts'

const ALLOC_SCALE = BUDGETS.phone.maxRenderScale // what graphics-settings.ts allocates for (`allocScale`)

/** What a growth allocates for, as graphics-settings.ts `fit` asks it: steered by default, at the governor's ceiling. */
const newCap = (canvas, e) => {
  const s = growScaleFor({ pinned: !!e.pinned, scale: e.scale, governorMax: e.governorMax ?? ALLOC_SCALE, allocScale: e.allocScale ?? ALLOC_SCALE })
  return [Math.round(canvas[0] * s), Math.round(canvas[1] * s)]
}
/** The cap before the review of #1733: the budget's largest scale, pinned or not. */
const oldCap = (canvas, e) => {
  const s = Math.max(e.allocScale ?? ALLOC_SCALE, e.scale)
  return [Math.round(canvas[0] * s), Math.round(canvas[1] * s)]
}

/** The rule before #1733 (graphics-settings.ts `fit`): grow to the size drawn this frame, at once. */
const oldPlan = ({ draw, alloc }) => (draw[0] > alloc[0] || draw[1] > alloc[1])
  ? { grow: [Math.max(draw[0], alloc[0]), Math.max(draw[1], alloc[1])], draw, settling: false }
  : { grow: null, draw, settling: false }

/**
 * Frames every 16 ms through `timeline` (canvas device px and governor scale by time); returns the growths and the
 * largest draw seen outside the allocation.
 */
function run(plan, timeline, endMs, capFor = newCap) {
  const at = (t) => { let cur = timeline[0]; for (const e of timeline) if (e.t <= t) cur = e; return cur }
  let canvas = at(0).canvas, changedAt = -Infinity
  const first = at(0)
  // (The first allocation is at the budget's largest scale, as `fit` makes it.)
  let alloc = [Math.round(first.canvas[0] * Math.max(first.allocScale ?? ALLOC_SCALE, first.scale)), Math.round(first.canvas[1] * Math.max(first.allocScale ?? ALLOC_SCALE, first.scale))]
  const growths = []
  let overflow = 0
  for (let t = 0; t <= endMs; t += 16) {
    const e = at(t)
    if (e.canvas[0] !== canvas[0] || e.canvas[1] !== canvas[1]) { canvas = e.canvas; changedAt = t }
    const draw = [Math.round(canvas[0] * e.scale), Math.round(canvas[1] * e.scale)]
    const c = capFor(canvas, e)
    const cap = [Math.max(draw[0], c[0]), Math.max(draw[1], c[1])]
    const p = plan({ draw, alloc, cap, sinceResizeMs: t - changedAt })
    if (p.grow) { growths.push({ t, to: p.grow }); alloc = [...p.grow] }
    if (p.draw[0] > alloc[0] || p.draw[1] > alloc[1]) overflow++
  }
  return { growths, alloc, overflow }
}

const LAND = [1652, 756], PORT = [756, 1652]
// iOS reports more than one size while it animates a turn; the governor (ceiling 0.67 here, an upscaler preset's) then
// steps the scale back up.
const G = { governorMax: 0.67 }
const turn = [
  { t: 0, canvas: LAND, scale: 0.59, ...G },
  { t: 500, canvas: [1100, 1200], scale: 0.59, ...G },
  { t: 600, canvas: [756, 1500], scale: 0.59, ...G },
  { t: 700, canvas: PORT, scale: 0.59, ...G },
  { t: 2000, canvas: PORT, scale: 0.63, ...G },
  { t: 2500, canvas: PORT, scale: 0.67, ...G },
]

// The old rule: the fault as measured.
assert.equal(ALLOC_SCALE, 1, 'the phone budget allocates for a full-scale frame (bay.ts BUDGETS.phone.maxRenderScale)')
const before = run(oldPlan, turn, 4000, oldCap)
assert.ok(before.growths.length >= 3, `old rule grows ${before.growths.length} times in one turn`)

// The new rule: one growth, after the size holds still, to the tier's largest scale; nothing drawn outside it.
const after = run(planTargetFit, turn, 4000)
assert.equal(after.growths.length, 1, `one growth a turn: ${JSON.stringify(after.growths)}`)
assert.ok(after.growths[0].t >= 700 + RESIZE_SETTLE_MS, `grew at ${after.growths[0].t} ms, before the size held still`)
// (Wider than the governor's ceiling across, the first allocation's full scale; as tall as its ceiling in portrait.)
assert.deepEqual(after.alloc, [LAND[0], Math.round(PORT[1] * 0.67)])
assert.equal(after.overflow, 0, 'a frame was drawn larger than what is allocated')

// Ten turns back and forth: memory flat after the first.
const flips = [{ t: 0, canvas: LAND, scale: 0.59 }]
for (let i = 0; i < 10; i++) flips.push({ t: 1000 + i * 1000, canvas: i % 2 ? LAND : PORT, scale: 0.59 })
const ten = run(planTargetFit, flips, 12000)
assert.equal(ten.growths.length, 1, `ten turns grow ${ten.growths.length} times`)

// A pinned (manual) scale grows to itself, not to the budget's ceiling (review of #1733: 4x the pixels on a desk).
const desk = [{ t: 0, canvas: [1280, 720], scale: 0.5, pinned: true }, { t: 100, canvas: [3840, 2160], scale: 0.5, pinned: true }]
assert.deepEqual(run(planTargetFit, desk, 1000).alloc, [1920, 1080], 'pinned 50%, 1280x720 -> 3840x2160')
assert.deepEqual(run(planTargetFit, desk, 1000, oldCap).alloc, [3840, 2160], 'the old cap grew to the full scale')
const pinnedTurn = [{ t: 0, canvas: LAND, scale: 0.59, pinned: true }, { t: 100, canvas: PORT, scale: 0.59, pinned: true }]
assert.deepEqual(run(planTargetFit, pinnedTurn, 1000).alloc, [1652, 975], 'pinned 59%, a phone turned')
assert.deepEqual(run(planTargetFit, pinnedTurn, 1000, oldCap).alloc, [1652, 1652], 'the old cap grew to a square')
// Steered with no lower ceiling: the governor may climb to the full scale, so the turn grows to it, once.
const steeredTurn = [{ t: 0, canvas: LAND, scale: 0.59 }, { t: 100, canvas: PORT, scale: 0.59 }, { t: 1500, canvas: PORT, scale: 1 }]
const steered = run(planTargetFit, steeredTurn, 3000)
assert.equal(steered.growths.length, 1)
assert.deepEqual(steered.alloc, [1652, 1652])

// Settling keeps the frame's shape: it is drawn smaller inside the allocation, not squashed.
const settling = planTargetFit({ draw: [446, 975], alloc: [1107, 507], cap: [507, 1107], sinceResizeMs: 50 })
assert.equal(settling.grow, null)
assert.ok(settling.settling && settling.draw[0] <= 1107 && settling.draw[1] <= 507)
assert.ok(Math.abs(settling.draw[0] / settling.draw[1] - 446 / 975) < 0.01, 'aspect kept while settling')
// A size that fits needs nothing.
assert.deepEqual(planTargetFit({ draw: [400, 300], alloc: [500, 400], cap: [500, 400], sinceResizeMs: 0 }), { grow: null, draw: [400, 300], settling: false })

// The crash box hears a resize and a growth (written at once, so `last:` names them if the tab dies there).
assert.ok(NOTABLE_CRASH_EVENTS.has('resize') && NOTABLE_CRASH_EVENTS.has('targets_grown'), 'crash box records resize and targets_grown')

console.log(`target-fit: ok (old rule ${before.growths.length} growths a turn, new 1; ten turns 1)`)
