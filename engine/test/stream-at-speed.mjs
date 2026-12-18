// The stream at speed (#704): what the page's own streamer (page/world.ts) asks for along a line, and in what order,
// held by the stream simulator (stream-sim.mjs: the real World under made-up makers and a clock of its own; no
// browser, no GPU).
//
//   1. `askAway`, the order's one rule: with no lead it is the distance from the eye in the box's sectors, as it was;
//      with a lead a column where the eye is heading counts as near as one under it, and none counts further.
//   2. What a speed asks for: nothing standing still, and the same columns a metre at 20, 40 and 80 m/s (4.7 with
//      four near boxes of 16 sectors), so the makers kept busy grow with speed and nothing else.
//   (3 to 5 run the two switches the page has off by default, `leadAsks` and `askOnAnswer`, both ways.)
//   3. Within the makers' reach (40 m/s, 8 ms a column) the finest box is whole to within a sector and a half of its
//      edge ahead of the eye, under 2% of what is made is wasted, and the lead changes nothing asked.
//   4. Past the makers' reach (80 m/s, 45 ms a column: over twice what eight makers can make) the road ahead is still whole:
//      the finest box 35 m or more ahead of the eye across a 16 m corridor, for 19 of 20 frames. Asked in order of
//      distance from the eye alone (`leadAsks` off, the order before #704) it is whole under 20 m ahead: the check
//      fails on the old order.
//   5. A maker is asked for its next column as it answers, not at the next frame (`askOnAnswer`). Six makers at 14 ms
//      a column and 80 m/s (400 columns a second asked; once a frame, 12 can leave a 30 fps frame: 360): they make
//      what is asked and all stay busy. Asked once a frame (the way before #704) they make 365 a second or fewer and
//      the backlog grows: the check fails on the old way.
//
//   node engine/test/stream-at-speed.mjs
import assert from 'node:assert/strict'
import { simulateStream, simRow, SIM_HEAD } from './stream-sim.mjs'

const { askAway } = await import('../page/world.ts')
let n = 0
const ok = async (name, fn) => { await fn(); console.log(`ok ${++n} ${name}`) }

await ok('askAway: the eye\'s distance with no lead; where the eye is heading counts as near as under it', () => {
  // A column 3 sectors east of the eye, sectors of 64 cells.
  assert.equal(askAway(192, 0, 0, 0, 0, 0, 64), 3)
  // The eye heading 8 sectors north: a column there is asked as if under the eye, one beside it by its distance from there.
  assert.equal(askAway(0, -512, 0, 0, 0, -512, 64), 0)
  assert.equal(askAway(64, -512, 0, 0, 0, -512, 64), 1)
  // One behind the eye is no further than it is from the eye.
  assert.equal(askAway(0, 256, 0, 0, 0, -512, 64), 4)
  assert.equal(askAway(192, 0, 0, 0, 0, 0, 128), 1.5)
})

const runs = {}
await ok('a speed asks for the same columns a metre, and standing still for none', async () => {
  runs.still = await simulateStream({ speed: 0, seconds: 5, makeMs: [8] })
  assert.equal(runs.still.asks, 0)
  for (const speed of [20, 40, 80]) {
    const r = runs[speed] = await simulateStream({ speed, seconds: 20, makeMs: [8] })
    const aMetre = r.asks / (speed * r.seconds)
    assert.ok(Math.abs(aMetre - 4.7) < 0.25, `${speed} m/s asks ${aMetre.toFixed(2)} columns a metre`)
    assert.ok(Math.abs(r.makersBusy - (aMetre * speed * 8) / 1000) < 0.05, `${speed} m/s keeps ${r.makersBusy} makers busy`)
  }
})

await ok('within the makers\' reach the finest box is whole to its edge, little is wasted, and the lead asks for nothing more', async () => {
  const led = runs[40], plain = await simulateStream({ speed: 40, seconds: 20, makeMs: [8], lead: false })
  assert.equal(led.asks, plain.asks, 'the lead changes the order, not what is asked')
  for (const r of [led, plain]) {
    assert.ok(r.ahead[0].p5M >= r.ahead[0].edgeM - 9.6, `the finest box is whole ${r.ahead[0].p5M} m ahead of ${r.ahead[0].edgeM}`)
    assert.ok(r.wastedPct < 2, `${r.wastedPct}% of what was made was not used`)
    assert.equal(r.stillWanted <= r.backlogMax, true)
  }
})

await ok('past the makers\' reach the road ahead is still whole, and in the old order it is not', async () => {
  const over = { speed: 80, seconds: 20, makeMs: [45] }
  const led = await simulateStream(over), plain = await simulateStream({ ...over, lead: false })
  console.log(`  ${SIM_HEAD}\n  ${simRow(led)}\n  ${simRow(plain)}  (leadAsks off)`)
  assert.ok(led.makersBusy >= 7.9, 'the makers are all busy: the stream is past its reach')
  assert.ok(led.ahead[0].p5M >= 35, `led, the finest box is whole ${led.ahead[0].p5M} m ahead for 19 frames of 20 (35 m or more)`)
  assert.ok(plain.ahead[0].p5M < 20, `by distance from the eye alone it is whole only ${plain.ahead[0].p5M} m ahead: the bound above fails on the old order`)
  // The coarser boxes are the stand-in for the finer: they are whole further out too.
  for (let l = 1; l < led.ahead.length; l++) assert.ok(led.ahead[l].p5M >= plain.ahead[l].p5M * 1.5, `box ${l}: ${led.ahead[l].p5M} m led, ${plain.ahead[l].p5M} m not`)
})

await ok('a maker is asked again as it answers: the makers make what a speed asks for, where once a frame they could not', async () => {
  const fast = { speed: 80, seconds: 20, makeMs: [14], workers: 6, farFrom: 9 }
  const now = await simulateStream(fast), aFrame = await simulateStream({ ...fast, askOnAnswer: false })
  console.log(`  ${SIM_HEAD}\n  ${simRow(now)}\n  ${simRow(aFrame)}  (askOnAnswer off)`)
  assert.ok(now.asksPerS >= 395, `asked as they answer, the makers took ${now.asksPerS} columns a second of the 400 asked`)
  assert.ok(now.makersBusy >= 5.4, `and ${now.makersBusy} of 6 were busy`)
  assert.ok(aFrame.asksPerS <= 365, `asked once a frame they took ${aFrame.asksPerS}: 12 a frame at 30 fps is 360`)
  assert.ok(now.stillWanted < aFrame.stillWanted, `and the backlog at the end was ${now.stillWanted} sectors against ${aFrame.stillWanted}`)
})

await ok('55 m/s with twelve desktop makers: the visible road wins over side and rear columns', async () => {
  const r = await simulateStream({
    line: [497011, 679075, 526506, 674170], speed: 55, fps: 30, seconds: 14, workers: 12, makeMs: [65, 95],
    surveyed: true, frustum: { tanHalfX: 1.6 }, audit: true,
    hintAt(x, z, hx, hz) {
      return { segments: Float64Array.of(x / 10, z / 10, hx * 150, hz * 150, 1 / 150 ** 2, 1), end: 6, signature: Math.floor(x / 64) }
    },
  })
  console.log('55 m/s: late', r.lateSectors, 'L0 p5', r.ahead[0].p5M, 'm, peak backlog', r.backlogMax)
  assert.ok(r.auditArmed >= 0.95 && r.backlogMax > 500)
  assert.equal(r.lateSectors, 0)
  assert.ok(r.ahead[0].p5M >= 30)
})
console.log(`stream-at-speed: ok (${n} checks)`)
