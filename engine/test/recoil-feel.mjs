// A shot is felt: the view and the arms are thrown, home again soon, and the aim is not moved (#2590).
//
//   node engine/test/recoil-feel.mjs
import assert from 'node:assert/strict'
const { RECOIL_FEEL, createRecoilPunch, recoilKick } = await import('../page/recoil-feel.ts')
const DEG = Math.PI / 180
const check = (what, fn) => { fn(); console.log(`  ok   ${what}`) }
/** One shot at a frame rate: the most it goes up, when, how far under its place after, and when it is home for good (within a twentieth). */
const one = (tool, fps, zoom = 1) => {
  const p = createRecoilPunch(), dt = 1 / fps
  p.shot(tool, zoom)
  let top = 0, when = 0, low = 0, home = 0, roll = 0, lens = 0
  for (let t = dt; t < 1.5; t += dt) {
    p.step(dt)
    if (p.pitch > top) { top = p.pitch; when = t }
    low = Math.min(low, p.pitch); roll = Math.max(roll, Math.abs(p.roll)); lens = Math.max(lens, p.lens)
    if (Math.abs(p.pitch) > top / 20) home = t
  }
  return { top: top / DEG, when, low: low / DEG, home, roll: roll / DEG, lens, end: Math.abs(p.pitch) }
}
check('every weapon that fires something solid throws the view as far as its table says, within a twentieth of a second or two, and lets it home', () => {
  for (const [tool, f] of Object.entries(RECOIL_FEEL)) {
    const r = one(tool, 1000)
    assert.ok(Math.abs(r.top - f.pitch) < 0.02 * f.pitch + 0.01, `${tool}: ${r.top.toFixed(2)} of ${f.pitch} degrees`)
    assert.ok(Math.abs(r.roll - f.roll) < 0.03 * f.roll + 0.01 && Math.abs(r.lens - f.lens) < 0.03 * f.lens + 0.01, tool)
    assert.ok(r.when < 0.08, `${tool} at the most after ${r.when.toFixed(3)} s`)
    assert.ok(r.home < 0.4, `${tool} home after ${r.home.toFixed(2)} s`)
    assert.ok(r.low < 0 && r.low > -0.12 * f.pitch, `${tool} past its place by ${r.low.toFixed(2)}`)
    assert.equal(r.end, 0, `${tool} is still in the end`)
  }
})
check('a first pistol shot is seen: at least 0.9 degrees, the heavy one twice that, and it is over before the next can be fired', () => {
  const small = one('sixSeven', 165), big = one('deagle', 165)
  assert.ok(small.top > 0.9 && big.top > 2 * small.top)
  assert.ok(small.home < 0.17, `${small.home.toFixed(3)} s`)
})
check('the same at 30, 60 and 165 frames a second, and a frame of a tenth of a second throws nothing away', () => {
  for (const tool of ['sixSeven', 'ak47', 'awp']) {
    const a = one(tool, 165), b = one(tool, 60), c = one(tool, 30)
    assert.ok(Math.abs(a.top - b.top) < 0.12 * a.top, `${tool}: ${a.top.toFixed(2)} and ${b.top.toFixed(2)}`)
    assert.ok(c.top > 0.6 * a.top, `${tool} at 30: ${c.top.toFixed(2)}`)
    assert.ok(one(tool, 10).top <= RECOIL_FEEL[tool].pitch + 0.01)
  }
})
check('held down, an automatic does not climb by its blows, and shots roll the view one way and the other', () => {
  const p = createRecoilPunch(); let top = 0, left = 0, right = 0
  for (let i = 0; i < 165 * 3; i++) {
    if (i % 16 === 0) p.shot('ak47')
    p.step(1 / 165); top = Math.max(top, p.pitch / DEG); left = Math.min(left, p.roll); right = Math.max(right, p.roll)
  }
  assert.ok(top < 1.35 * RECOIL_FEEL.ak47.pitch, `${top.toFixed(2)}`); assert.ok(left < 0 && right > 0)
})
check('through a scope the blow looks as large as without: its angle is as much less as the picture is larger', () => {
  assert.ok(Math.abs(one('awp', 1000, 4).top * 4 - one('awp', 1000).top) < 0.05)
})
check('a tool that throws nothing solid moves nothing', () => {
  for (const tool of ['laser', 'saber', 'grapple', null]) assert.equal(one(tool, 60).top, 0)
})
check('the arms are thrown at once and are down again: at the most at the peak, under a twentieth by six of them', () => {
  for (const f of Object.values(RECOIL_FEEL)) {
    assert.ok(Math.abs(recoilKick(f.peak, f.peak) - 1) < 1e-9 && recoilKick(f.peak * 6, f.peak) < 0.05)
    assert.ok(recoilKick(1 / 165, f.peak) > 0.15, 'seen in the first frame after the shot')
  }
  assert.equal(recoilKick(Infinity, 0.03), 0); assert.equal(recoilKick(-1, 0.03), 0); assert.equal(recoilKick(NaN, 0.03), 0)
})
console.log('recoil-feel: all ok')
