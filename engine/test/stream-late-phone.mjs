// No late L0 sectors on a phone turning a corner at street speed (#1737), held by the stream simulator (stream-sim.mjs:
// the page's own World, plan, asks and late audit under made-up makers and a clock of its own; no browser, no GPU).
//
// The owner drove an iPhone held sideways (826 x 378, a view about 50 degrees either side) north up Divisadero St,
// left onto Haight St and west past its 1000 block at about 18 m/s, and the page counted six L0 sectors in view within
// 20 m late (`late_sector_in_frustum`, world.ts `auditFrustumLateness`).
//
// At 30 ms/column the earlier view band left 6 L0 columns late and 2,976 missing
// skirt sector-frames. Hold both at zero, including when the queue saturates.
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
const PAGED_BASE = {
  25: { noViewBandLate: 0, maxLate: 0, l1p5: 112, l1p50: 118.4, maxMissing: 0, maxLongest: 0 },
  28: { noViewBandLate: 5, maxLate: 0, l1p5: 112, l1p50: 118.4, maxMissing: 0, maxLongest: 0 },
  30: { noViewBandLate: 15, maxLate: 0, l1p5: 112, l1p50: 115.2, maxMissing: 0, maxLongest: 0 },
}

for (const ms of [25, 28, 30]) {
  await ok(`phone, 18 m/s, ${ms} ms an L0 column: no L0 sectors in view within 20 m late, and L1 >= 112 m`, async () => {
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

// Wide driving view with both makers saturated. Protect the 100 m road ahead
// as well as the visible L0 strip, even when the full skirts cannot keep up.
for (const speed of [30, 40]) {
  await ok(`phone, ${speed} m/s, 30 ms per column: no late L0 and 100 m of L1 ahead`, async () => {
    const r = await simulateStream({ line: [497011, 679075, 526506, 674170], speed, fps: 30, seconds: 14,
      workers: 2, makeMs: [30, 45], grid: [8, 8, 8], levels: 8, phone: true, surveyed: true,
      frustum: { tanHalfX: Math.tan(40 * Math.PI / 180) * 826 / 378 }, audit: true, hintAt })
    console.log(`  ${r.lateSectors} late, L1 p5 ${r.ahead[1].p5M} m, ${r.skirts.missingSectorFrames} missing skirt sector-frames`)
    assert.ok(r.auditArmed >= 0.95 && r.backlogMax > 500)
    assert.equal(r.lateSectors, 0)
    assert.ok(r.ahead[1].p5M >= 100, 'the forward L1 road fell inside the 100 m skirt')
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

    // Both workers stay busy. With a full city outstanding, a turn must replace
    // the queued forward strip even before the velocity estimate catches up.
    world.leadX = 900
    const face = sign => {
      world.setFrustum({ eye: [94, y, 94], forward: [sign, 0, 0], right: [0, 0, sign], tanHalfX })
      world.replan([94, y, 94])
      assert.equal(world.asks.length, 64)
      const rank = (sx, sz) => world.asks.find(a => !a.level && a.sx === sx && a.sz === sz)?.rank ?? Infinity
      const near = rank(1 + 2 * sign, 3)
      assert.ok(near < 1.5 && near < rank(1 - 2 * sign, 3), 'visible L0 wins over rear work and tile affinity')
      assert.ok(near < Math.min(...world.asks.filter(a => a.level > 0).map(a => a.rank)), 'visible L0 wins over the skirts')
      if (sign > 0) assert.ok(rank(7, 4) < 1.5, '38 m ahead, 19 m to the side, inside the swept audit circle')
    }
    face(1)
    face(-1)
    world.leadX = 0
    world.replan([94, y, 94])
    assert.ok(world.asks.length > 500, 'deferred columns return on stopping')
    for (const w of world.workers) w.worker.terminate?.()
  } finally {
    if (before) bay.setBudgetTier(before)
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
    if (prevUsage === undefined) delete globalThis.GPUBufferUsage; else globalThis.GPUBufferUsage = prevUsage
  }
})

console.log(`stream-late-phone: ok (${n} checks)`)
process.exit(0)
