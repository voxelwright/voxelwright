// No late L0 sectors on a phone turning a corner at street speed (#1737), held by the stream simulator (stream-sim.mjs:
// the page's own World, plan, asks and late audit under made-up makers and a clock of its own; no browser, no GPU).
//
// The owner drove an iPhone held sideways (826 x 378, a view about 50 degrees either side) north up Divisadero St,
// left onto Haight St and west past its 1000 block at about 18 m/s, and the page counted six L0 sectors in view within
// 20 m late (`late_sector_in_frustum`, world.ts `auditFrustumLateness`). Here two makers take 40 ms an L0 column
// (60 for coarser): more than they can keep up with, so order decides what is late. With #1654's 14 m safety ring
// applied to columns in view too, side columns 14 to 20 m off ranked behind every L1/L2 skirt and pre-bake:
// 17 late on c8e244ee0 at 40 ms (and more at 60), none on its parent, none with the ring kept at 28 m for columns in view.
//
//   node engine/test/stream-late-phone.mjs
import assert from 'node:assert/strict'
import { simulateStream } from './stream-sim.mjs'

// Metres, x east and z south: up Divisadero St from Castro St, left at Haight St, west past its 1000 block.
const way = [[49611, 69528], [49578, 69413], [49568, 69414], [49460, 69430], [49389, 69445], [49320, 69458]]
const seg = new Float64Array(6)
let signature = 0
// What the road predictor tells the streamer: the road 150 m on along the heading.
const hintAt = (x, z, hx, hz) => { seg.set([x / 10, z / 10, hx * 150, hz * 150, 1 / 150 ** 2, 1]); return { segments: seg, end: 6, race: false, braking: false, signature: ++signature } }
for (const ms of [40, 60]) {
  const r = await simulateStream({ line: way.flatMap(([x, z]) => [x * 10, z * 10]), speed: 18, fps: 50, seconds: 30, workers: 2, makeMs: [ms, ms * 1.5],
    grid: [8, 8, 8], levels: 8, phone: true, surveyed: true, frustum: { tanHalfX: Math.tan(29 * Math.PI / 180) * 826 / 378 }, audit: true, hintAt })
  console.log(`phone, 18 m/s, ${ms} ms an L0 column: ${r.lateSectors} late, audit armed ${Math.round(r.auditArmed * 100)}% of frames; finest box ${r.grid0.join(' x ')}, whole ${r.ahead[0].p5M}/${r.ahead[0].p50M} m ahead (p5/median), backlog ${r.backlogMax}`)
  assert.deepEqual(r.grid0, [16, 8, 16], "the phone's surveyed finest box (#1654)")
  assert.ok(r.auditArmed >= 0.95, `the audit must be armed to count (${r.auditArmed})`)
  assert.ok(r.backlogMax > 1000, `the makers must be behind for order to matter (backlog ${r.backlogMax})`)
  assert.equal(r.lateSectors, 0, `late L0 sectors at ${JSON.stringify(r.late.slice(0, 6))}`)
}
console.log('stream-late-phone: ok')
