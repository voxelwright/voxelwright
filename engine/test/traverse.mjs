// Going over, up and across things on foot (#2498), on the built core: what move the body picks for what stands ahead, where
// it takes it, and that it neither goes through anything nor is left hanging in the air. The moves here are drawn with a
// ruler, so that this holds whatever the recordings are; kits/test/climb-clips.mjs holds the recordings themselves.
import assert from 'node:assert/strict'
import { course } from '../../kits/test/motion/course.mjs'

const HZ = 30
/** A way through points `[t, f, u]`, from its edge. */
const way = (points) => {
  const seconds = points.at(-1)[0], n = Math.round(seconds * HZ) + 1, out = new Float32Array(n * 3)
  for (let i = 0; i < n; i++) {
    const t = i / HZ, k = Math.max(1, points.findIndex((p) => p[0] >= t)), a = points[k - 1], b = points[k], u = Math.min(1, (t - a[0]) / (b[0] - a[0]))
    out[i * 3] = a[1] + (b[1] - a[1]) * u; out[i * 3 + 1] = a[2] + (b[2] - a[2]) * u
  }
  return out
}
const take = (points, { plant, land, depth = 3, floor = -9.5, past = false, grips = [] }) => ({ seconds: points.at(-1)[0], hz: HZ, way: way(points), plant, land, depth, floor, past, grips })
const both = (from, to) => [{ right: false, from, to, f: 1.5, r: -2 }, { right: true, from, to, f: 1.5, r: 2 }]
const over = take([[0, -20, -9.5], [0.35, -5, -6], [0.55, 4, 1], [0.8, 16, -9.5], [1, 28, -9.5]], { plant: 0.35, land: 0.8, past: true, grips: both(0.35, 0.55) })
const onto = (rise, seconds) => take([[0, -14, -rise], [0.3, -4, -rise + 3], [seconds * 0.7, -2, -2], [seconds, 5, 0]], { plant: 0.3, land: seconds, depth: 20, floor: -rise, grips: both(0.3, seconds * 0.8) })
const flat = (length, seconds, land) => take([[0, 0, 0], [seconds, length, 0]], { plant: 0.05, land, floor: 0 })
const TAKES = {
  vaultSpeed: over, vaultKong: over, vaultStep: over, hoodSlide: over, mantleRun: onto(10, 0.8), mantleHigh: onto(17, 1.2), wallClimb: onto(25, 1.6), ledgeClimb: onto(20.5, 1.1),
  ledgeHang: flat(0, 2, 2), ledgeHop: flat(0, 0.8, 0.8), shimmyL: flat(0, 1, 1), shimmyR: flat(0, 1, 1), wallUp: flat(0, 1, 1), leap: flat(50, 1, 0.9), dropRoll: flat(40, 1, 0.9), landHeavy: flat(4, 1, 0.9), slide: flat(40, 1, 0.9),
}

const FAST = ['KeyW', 'ShiftLeft']
/** Runs a course by `keys(state)` for `seconds`, and tells what happened. */
function run({ seconds = 4, keys, ...o }) {
  const c = course({ takes: TAKES, ...o }), rows = []
  let last = { t: 0, at: [0, 0, 0], take: null }
  for (let i = 0; i < seconds * 60; i++) rows.push(last = c.step(keys(last)))
  const did = rows.map((r) => r.take).filter((t, i, all) => t && t !== all[i - 1]), busy = rows.filter((r) => r.take).length / 60
  return { rows, did, busy, end: rows.at(-1), high: Math.max(...rows.map((r) => r.at[1])) }
}
/** The furthest the body's place goes in one frame, and whether it ever stands inside a block. */
const smooth = (rows) => Math.max(...rows.slice(1).map((r, i) => Math.hypot(...r.at.map((v, a) => v - rows[i].at[a]))))
const say = (what, r) => console.log(`  ${what}: ${r.did.join(', ') || 'nothing'} (${r.busy.toFixed(1)} s); ends at ${r.end.at.map((v) => (v / 10).toFixed(1)).join(', ')} m, up to ${(r.high / 10).toFixed(1)} m, ${(smooth(r.rows) / 10).toFixed(2)} m a frame at the most`)

for (const own of [false, true]) {
  console.log(own ? 'in a shared world, by the page' : 'alone, by the core')
  const go = (o) => run({ own, ...o })
  const space = (from, to) => (s) => [...FAST, ...(s.at[2] > from && s.at[2] < to ? ['Space'] : [])]
  {
    const r = go({ blocks: [[-60, 0, 120, 60, 10, 123]], keys: space(100, 115) })
    say('a wall 1 m high at a sprint', r)
    assert.ok(/^vault(Speed|Kong)$/.test(r.did[0]) && r.did.length === 1, 'one vault')
    assert.ok(r.end.at[2] > 160 && Math.abs(r.end.at[1]) < 1.5, 'and runs on past it, on the floor')
    assert.ok(r.rows.every((s) => s.at[2] < 120 || s.at[2] > 123 || s.at[1] > -9.5), 'over it and not through it')
    assert.ok(smooth(r.rows) < 2.4, 'and is not thrown along by it')
  }
  {
    const r = go({ blocks: [[-60, 0, 90, 60, 17, 160]], keys: (s) => ['KeyW', ...(s.at[2] > 72 && s.at[2] < 100 ? ['Space'] : [])] })
    say('a block 1.7 m high', r)
    assert.equal(r.did[0], 'mantleHigh')
    assert.ok(r.high > 16.5 && r.rows.some((s) => s.at[2] > 100 && Math.abs(s.at[1] - 17) < 1), 'and stands on it')
  }
  {
    const r = go({ blocks: [[-60, 0, 90, 60, 25, 200]], keys: (s) => ['KeyW', ...(s.at[2] > 72 && s.at[2] < 100 ? ['Space'] : [])] })
    say('a wall 2.5 m high', r)
    assert.equal(r.did[0], 'wallClimb')
    assert.ok(Math.abs(r.end.at[1] - 25) < 1.5, 'and stands on top of it')
  }
  {
    const r = go({ seconds: 14, blocks: [[-60, 0, 90, 60, 90, 200]], keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) })
    say('a bare wall 9 m high, Space held', r)
    assert.ok(r.did.includes('wallUp') && r.did.includes('ledgeClimb'), 'hand over hand, and over its top')
    assert.ok(Math.abs(r.end.at[1] - 90) < 1.5, 'and stands on the roof')
  }
  {
    // Ledges a metre and a half apart that stand out by 2.
    const ledges = [30, 45, 60, 75].map((y) => [-60, y - 1, 88, 60, y, 90])
    const r = go({ seconds: 14, blocks: [[-60, 0, 90, 60, 90, 200], ...ledges], keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) })
    say('the same with ledges', r)
    assert.ok(r.did.filter((d) => d === 'ledgeHop').length >= 3, 'from ledge to ledge')
    assert.ok(Math.abs(r.end.at[1] - 90) < 1.5, 'and stands on the roof')
  }
  {
    const r = go({ floor: 100, blocks: [[-60, -30, 145, 60, 0, 300]], keys: space(60, 104) })
    say('a gap of 4.5 m between two roofs at a sprint', r)
    assert.equal(r.did[0], 'leap')
    assert.ok(r.end.at[2] > 160 && Math.abs(r.end.at[1]) < 1.5, 'and is on the other')
  }
  {
    const r = go({ floor: 100, blocks: [[-60, -45, 100, 60, -44, 300]], keys: () => FAST })
    say('a drop of 4.4 m at a run', r)
    assert.equal(r.did[0], 'dropRoll')
  }
  {
    const r = go({ seconds: 3, keys: (s) => (s.t > 1 && s.t < 1.1 ? ['KeyW', 'Space'] : ['KeyW']) })
    say('Space with nothing ahead', r)
    assert.ok(!r.did.length && r.high > 6 && r.high < 11, 'is a jump')
  }
  {
    const r = go({ seconds: 8, blocks: [[-60, 0, 90, 60, 90, 200]], keys: (s) => (s.t < 4.5 ? ['KeyW', 'Space'] : ['KeyC']) })
    say('let go of half way up', r)
    assert.ok(r.high > 15 && r.end.at[1] < 1.5, 'falls to the floor')
  }
}
