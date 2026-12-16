// No late L0 sectors on a phone turning a corner at street speed (#1737), held by the stream simulator (stream-sim.mjs:
// the page's own World, plan, asks and late audit under made-up makers and a clock of its own; no browser, no GPU).
//
// The owner drove an iPhone held sideways (826 x 378, a view about 50 degrees either side) north up Divisadero St,
// left onto Haight St and west past its 1000 block at about 18 m/s, and the page counted six L0 sectors in view within
// 20 m late (`late_sector_in_frustum`, world.ts `auditFrustumLateness`).
//
// On paged storage (#1876; real paged SF already disabled legacy `planAhead` and `breadcrumbCache` on `origin/main`):
//   - At 25 ms/col (2 makers keep up): 0 late L0 sectors, 0 missing skirt sector-frames, L1 whole ahead 112/118.4 m
//     (12–18.4 m past the 100 m skirt; 3.2 m = 1 L1 quarter-sector less than legacy `planAhead`'s 115.2/121.6 m because
//     newly shifted outer rim columns bake on shift instead of pre-baking into legacy `staged`).
//   - At 28 ms/col (the paged ask-order threshold where 2 makers still hold 0 skirt holes): without `viewBand` 5 L0
//     sectors are late; with `viewBand` (14–28 m in view ranked ahead of side fill) 0 are late with 0 skirt holes.
//   - At 30 ms/col (just into saturation): without `viewBand` 15 L0 sectors are late; with `viewBand` 6 are late
//     (under half) while L1 stays 112/115.2 m (still past the 100 m skirt) and skirt holes stay bounded.
//   - Whether an L0 column is in view is asked from where the eye is now (`columnInViewFrom`): the kept frustum lags
//     by up to 32 cells along an axis, so a column behind the eye must not pass as one round the old eye.
//
//   node engine/test/stream-late-phone.mjs
import assert from 'node:assert/strict'
import { simulateStream } from './stream-sim.mjs'

let n = 0
const ok = async (name, fn) => { await fn(); console.log(`ok ${++n} ${name}`) }

// Metres, x east and z south: up Divisadero St from Castro St, left at Haight St, west past its 1000 block.
const way = [[49611, 69528], [49578, 69413], [49568, 69414], [49460, 69430], [49389, 69445], [49320, 69458]]
const seg = new Float64Array(6)
let signature = 0
// What the road predictor tells the streamer: the road 150 m on along the heading.
const hintAt = (x, z, hx, hz) => { seg.set([x / 10, z / 10, hx * 150, hz * 150, 1 / 150 ** 2, 1]); return { segments: seg, end: 6, race: false, braking: false, signature: ++signature } }
const tanHalfX = Math.tan(29 * Math.PI / 180) * 826 / 378
// Measured paged-path baselines without `viewBand` (`origin/main` with `planAhead`/`breadcrumbCache` off, matching real
// paged SF): at 25/28 ms skirts stay 0 and L1 holds 112/118.4 m; at 28 ms `viewBand` eliminates all 5 late L0 sectors;
// at 30 ms `viewBand` cuts late L0 sectors from 15 to 6 (<= half) while keeping L1 >= 112/115.2 m and skirts <= 3000.
const PAGED_BASE = {
  25: { noViewBandLate: 0, maxLate: 0, l1p5: 112, l1p50: 118.4, maxMissing: 0, maxLongest: 0 },
  28: { noViewBandLate: 5, maxLate: 0, l1p5: 112, l1p50: 118.4, maxMissing: 0, maxLongest: 0 },
  30: { noViewBandLate: 15, maxLate: 7, l1p5: 112, l1p50: 115.2, maxMissing: 3000, maxLongest: 80 },
}

for (const ms of [25, 28, 30]) {
  await ok(`phone, 18 m/s, ${ms} ms an L0 column: ${ms <= 28 ? 'no' : 'under half'} L0 sectors in view within 20 m late, and L1 >= 112 m`, async () => {
    const r = await simulateStream({ line: way.flatMap(([x, z]) => [x * 10, z * 10]), speed: 18, fps: 50, seconds: 30, workers: 2, makeMs: [ms, ms * 1.5],
      grid: [8, 8, 8], levels: 8, phone: true, surveyed: true, frustum: { tanHalfX }, audit: true, hintAt })
    const [a0, a1, a2] = r.ahead, b = PAGED_BASE[ms]
    console.log(`  ${r.lateSectors} late (without viewBand: ${b.noViewBandLate}), audit armed ${Math.round(r.auditArmed * 100)}%; whole ahead p5/median L0 ${a0.p5M}/${a0.p50M}, L1 ${a1.p5M}/${a1.p50M} (floor ${b.l1p5}/${b.l1p50}), L2 ${a2.p5M}/${a2.p50M} m; skirts ${r.skirts.missingSectorFrames} sector-frames missing (cap ${b.maxMissing}), longest hole ${r.skirts.longestColumnFrames} frames (cap ${b.maxLongest})`)
    assert.deepEqual(r.grid0, [16, 8, 16], "the phone's surveyed finest box (#1654)")
    assert.ok(r.auditArmed >= 0.95, `the audit must be armed to count (${r.auditArmed})`)
    assert.ok(r.backlogMax > 500, `the makers must be behind for order to matter (backlog ${r.backlogMax})`)
    assert.ok(r.lateSectors <= b.maxLate, `${r.lateSectors} late L0 sectors (cap ${b.maxLate}; without viewBand: ${b.noViewBandLate}) at ${JSON.stringify(r.late.slice(0, 6))}`)
    assert.ok(a1.p50M >= b.l1p50 && a1.p5M >= b.l1p5, `L1 whole ahead ${a1.p5M}/${a1.p50M} m, under paged floor ${b.l1p5}/${b.l1p50}`)
    assert.ok(r.skirts.missingSectorFrames <= b.maxMissing, `the skirts missed ${r.skirts.missingSectorFrames} sector-frames, over cap ${b.maxMissing}`)
    assert.ok(r.skirts.longestColumnFrames <= b.maxLongest, `a skirt column was missing ${r.skirts.longestColumnFrames} frames, over cap ${b.maxLongest}`)
  })
}

await ok('a column behind the eye is not promoted as in view when the kept frustum is an old eye\'s', async () => {
  // The page's World with makers that take nothing (both busy), so every ask stays listed with its rank.
  const prevWorker = globalThis.Worker, prevUsage = globalThis.GPUBufferUsage
  globalThis.Worker = class { postMessage() {} terminate() {} }
  globalThis.GPUBufferUsage = { STORAGE: 1, COPY_DST: 2, COPY_SRC: 4 }
  const bay = await import('../page/bay.ts')
  const before = Object.keys(bay.BUDGETS).find((k) => bay.BUDGETS[k] === bay.BUDGET)
  bay.setBudgetTier('phone')
  try {
    const { World } = await import('../page/world.ts')
    const device = { createBuffer: (d) => ({ ...d, destroy() {} }), createCommandEncoder: () => ({ copyBufferToBuffer() {}, finish: () => ({}) }), queue: { submit() {}, writeBuffer() {} } }
    const world = new World(device, { grid: [8, 8, 8], levels: 8, poolWords: (160 << 20) / 4, workers: 2, surveyedWalls: true, compactL0: true, merge: () => ({ kind: 'rows', words: new Int32Array(0), minY: 0, maxY: 0 }) })
    for (const w of world.workers) w.busy = 2
    const d = Math.SQRT1_2, y = 13
    // The road ahead from where the eye is, in metres: nothing behind the eye lies in its corridor.
    const hint = (x, z, k) => world.setStreamHint({ segments: new Float64Array([x / 10, z / 10, d * 150, d * 150, 1 / 150 ** 2, 1]), end: 6, race: false, braking: false, signature: k })
    const look = (x, z) => world.setFrustum({ eye: [x, y, z], forward: [d, 0, d], right: [-d, 0, d], tanHalfX }, false)
    hint(63, 63, 1)
    look(63, 63)
    world.update([63, y, 63])
    hint(94, 94, 2)
    // 31 cells along each axis: under the frustum's 32, so it is still the one set at (63, 63).
    look(94, 94)
    world.update([94, y, 94])
    world.replan([94, y, 94])
    const ask = world.asks.find((a) => a.level === 0 && a.sx === -1 && a.sz === -1)
    assert.ok(ask, 'L0 column (-1, -1), 17.8 m behind the eye, is asked for')
    console.log(`  L0 column (-1, -1), behind the eye: rank ${ask.rank.toFixed(3)}`)
    assert.ok(ask.rank > 4, `a column behind the eye ranks ${ask.rank.toFixed(3)}, as if in view`)
    for (const w of world.workers) w.worker.terminate?.()
  } finally {
    if (before) bay.setBudgetTier(before)
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }
})

console.log(`stream-late-phone: ok (${n} checks)`)
process.exit(0)
