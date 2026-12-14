// No late L0 sectors on a phone turning a corner at street speed (#1737), held by the stream simulator (stream-sim.mjs:
// the page's own World, plan, asks and late audit under made-up makers and a clock of its own; no browser, no GPU).
//
// The owner drove an iPhone held sideways (826 x 378, a view about 50 degrees either side) north up Divisadero St,
// left onto Haight St and west past its 1000 block at about 18 m/s, and the page counted six L0 sectors in view within
// 20 m late (`late_sector_in_frustum`, world.ts `auditFrustumLateness`). Here two makers take 25 or 35 ms an L0 column
// (half as much again for coarser). At 25 they keep up with everything but the order of asks still decides what is
// late; at 35 they cannot keep up, and nothing can be had without taking it from something else.
//
// 1. With #1654's 14 m safety ring for columns in view too, side columns 14 to 20 m off ranked as side fill, behind
//    every pre-bake: 4 late at 25 ms and 14 at 35 on c8e244ee0. The in-view band 14 to 28 m now ranks after the nearer
//    skirts and ahead of pre-bakes and side fill (world.ts `viewBand`): none late at 25, fewer at 35.
// 2. That band must not be paid for by the 100 m skirts: L1 reach ahead and the skirts' missing sectors are no worse
//    than on c8e244ee0 (its figures below, measured on this fixture). The first cut of this fix ranked the band ahead of
//    every skirt: at 35 ms the skirts missed more and longer, and at 60 ms L1's median reach ahead fell from 108.8 to 80 m.
// 3. Whether an L0 column is in view is asked from where the eye is now: the frustum the world keeps is set again only
//    when the eye has moved 32 cells along an axis, so a column behind the eye could pass as the 3 x 3 round the old one.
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
// c8e244ee0 on this fixture: late L0 sectors, L1 reach ahead p5/median (m), the skirts' missing sector-frames and the
// longest any skirt column stayed missing (frames).
const BASE = { 25: { late: 4, l1p5: 115.2, l1p50: 121.6, missing: 0, longest: 0 }, 35: { late: 14, l1p5: 112, l1p50: 118.4, missing: 69272, longest: 329 } }

for (const ms of [25, 35]) {
  await ok(`phone, 18 m/s, ${ms} ms an L0 column: ${ms === 25 ? 'no' : 'fewer'} L0 sectors in view within 20 m late, and the 100 m skirts no worse than before`, async () => {
    const r = await simulateStream({ line: way.flatMap(([x, z]) => [x * 10, z * 10]), speed: 18, fps: 50, seconds: 30, workers: 2, makeMs: [ms, ms * 1.5],
      grid: [8, 8, 8], levels: 8, phone: true, surveyed: true, frustum: { tanHalfX }, audit: true, hintAt })
    const [a0, a1, a2] = r.ahead, b = BASE[ms]
    console.log(`  ${r.lateSectors} late (was ${b.late}), audit armed ${Math.round(r.auditArmed * 100)}%; whole ahead p5/median L0 ${a0.p5M}/${a0.p50M}, L1 ${a1.p5M}/${a1.p50M} (was ${b.l1p5}/${b.l1p50}), L2 ${a2.p5M}/${a2.p50M} m; skirts ${r.skirts.missingSectorFrames} sector-frames missing (was ${b.missing}), longest hole ${r.skirts.longestColumnFrames} frames (was ${b.longest})`)
    assert.deepEqual(r.grid0, [16, 8, 16], "the phone's surveyed finest box (#1654)")
    assert.ok(r.auditArmed >= 0.95, `the audit must be armed to count (${r.auditArmed})`)
    assert.ok(r.backlogMax > 500, `the makers must be behind for order to matter (backlog ${r.backlogMax})`)
    if (ms === 25) assert.equal(r.lateSectors, 0, `late L0 sectors at ${JSON.stringify(r.late.slice(0, 6))}`)
    else assert.ok(r.lateSectors <= b.late / 2, `${r.lateSectors} late L0 sectors, not under half c8e244ee0's ${b.late}`)
    assert.ok(a1.p50M >= b.l1p50 && a1.p5M >= b.l1p5, `L1 whole ahead ${a1.p5M}/${a1.p50M} m, under c8e244ee0's ${b.l1p5}/${b.l1p50}`)
    assert.ok(r.skirts.missingSectorFrames <= b.missing, `the skirts missed ${r.skirts.missingSectorFrames} sector-frames, over c8e244ee0's ${b.missing}`)
    assert.ok(r.skirts.longestColumnFrames <= b.longest, `a skirt column was missing ${r.skirts.longestColumnFrames} frames, over c8e244ee0's ${b.longest}`)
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
