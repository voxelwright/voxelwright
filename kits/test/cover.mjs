// Taking cover on foot (#2568), on the built core: what a press of Cover finds, where it puts the body and how it goes on.
// The takes here are drawn with a ruler (motion/course.mjs `RULED`), so this holds whatever the recordings are.
import assert from 'node:assert/strict'
import { COVER } from '../../engine/page/cover.ts'
import { RULED, course, onCar, outline } from './motion/course.mjs'

const WALL = [-60, 0, 40, 60, 40, 44], LOW = [-60, 0, 40, 60, 10, 43]
const deg = (a) => Math.round(a * 180 / Math.PI)
/** How far round from `to` a yaw is (degrees). */
const round = (yaw, to) => Math.abs(deg(yaw - to - Math.round((yaw - to) / (2 * Math.PI)) * 2 * Math.PI))

/** Runs a course by `keys(state)`, a list of what is held, for `seconds`. */
function run({ seconds = 4, fps = 60, keys, each, ...o }) {
  const c = course({ takes: RULED, fps, ...o }), rows = []
  let last = { t: 0, at: [0, 0, 0], take: null }
  for (let i = 0; i < seconds * fps; i++) { each?.(last, c); rows.push(last = { ...c.step(keys(last, c)), low: c.me.crouching, eye: c.pose.y * 10 - 513, eyeX: c.pose.x * 10 - 700, doings: c.me.doings }) }
  return { c, rows, end: rows.at(-1), did: rows.map((r) => r.take).filter((t, i, all) => t !== all[i - 1]) }
}
const within = (from, to) => (s) => s.t > from && s.t < to
const press = (at, ...rest) => (s) => [...(s.t >= at && s.t < at + 0.05 ? ['KeyQ'] : []), ...rest.flatMap(([when, key]) => (when(s) ? [key] : []))]
const jump = (rows) => Math.max(...rows.slice(1).map((r, i) => Math.hypot(...r.at.map((v, a) => v - rows[i].at[a]))))

for (const own of [false, true]) {
  console.log(own ? 'in a shared world, by the page' : 'alone, by the core')
  const go = (o) => run({ own, ...o })
  {
    const r = go({ blocks: [WALL], keys: press(0.5), seconds: 3 })
    console.log(`  a wall 4 m high, 4 m off: ${r.did.join(', ')}`)
    assert.ok(!r.did.some((d) => d?.startsWith('cover')), 'too far off: nothing is done')
    assert.equal(r.c.told.length, 1, 'and it says so')
  }
  for (const [what, block, take, out] of [['a wall 4 m high', WALL, 'coverStand', COVER.out.tall], ['a wall 1 m high', LOW, 'coverLow', COVER.out.low]]) {
    const r = go({ blocks: [block], keys: press(1, [(s) => s.t < 1, 'KeyW']), seconds: 4 }), off = 40 - r.end.at[2]
    console.log(`  ${what}: ${r.did.join(', ')}; ${off.toFixed(2)} cells off it, facing ${deg(r.end.yaw)}, up to ${jump(r.rows).toFixed(2)} cells a frame`)
    assert.equal(r.end.take, take)
    assert.ok(Math.abs(off - out) < 0.35, 'its back is on the wall')
    assert.ok(round(r.end.yaw, Math.PI) < 4, 'and it looks away from it')
    assert.ok(Math.abs(r.end.at[1]) < 0.5, 'standing on the floor')
    assert.equal(r.end.low, take === 'coverLow', 'down behind what is low only')
    assert.ok(jump(r.rows) < 2.2, 'and is not thrown there')
    assert.ok(r.rows.every((s) => s.at[2] < 40), 'nor through it')
  }
  {
    // Along it to its end, and no further. The eye looks at the wall: D is to its right.
    const wall = [-60, 0, 40, 12, 40, 44]
    const r = go({ blocks: [wall], keys: press(1, [(s) => s.t < 1, 'KeyW'], [within(2, 6), 'KeyD']), seconds: 7 })
    console.log(`  along it to its right end: ${r.did.join(', ')}; at ${r.end.at[0].toFixed(1)} of 12`)
    assert.ok(r.did.includes('coverSideL') && !r.did.includes('coverSideR'), 'to the wall\'s right is to the left of one with their back to it')
    assert.ok(r.end.at[0] > 8 && r.end.at[0] < 11.5, 'as far as it hides them')
    const l = go({ blocks: [LOW], keys: press(1, [(s) => s.t < 1, 'KeyW'], [within(2, 4), 'KeyA']), seconds: 5 })
    assert.ok(l.did.includes('coverLowR') && l.end.at[0] < -8 && l.end.take === 'coverLow', 'the same down behind a low one, the other way')
  }
  {
    // A fighter's aim: the right shoulder past the right end, and in again when it is let go.
    for (const [s, from] of [[1, 6], [-1, -6]]) {
      const wall = s > 0 ? [-60, 0, 40, 12, 40, 44] : [-12, 0, 40, 60, 40, 44]
      const r = go({ blocks: [wall], keys: press(1, [(s) => s.t < 1, 'KeyW'], [(q) => q.t > 1.6 && q.at[0] * s < from * s, s > 0 ? 'KeyD' : 'KeyA']), each: (q, c) => { c.me.raises = q.t > 3 && q.t < 5 }, seconds: 7 })
      const out = r.rows.filter((q) => q.t > 4 && q.t < 5)
      console.log(`  aiming round the ${s > 0 ? 'right' : 'left'} end: at ${out.at(-1).at[0].toFixed(1)} of ${12 * s}, facing ${deg(out.at(-1).yaw)}, the eye ${(out.at(-1).eyeX - out.at(-1).at[0]).toFixed(1)} aside; then ${r.end.at[0].toFixed(1)}, ${r.end.take}`)
      assert.ok(out.every((q) => q.take === 'coverOut' && q.at[0] * s > 14 && q.at[0] * s < 18 && round(q.yaw, 0) < 4), 'out past it, facing where the eye looks')
      assert.ok(Math.sign(out.at(-1).eyeX - out.at(-1).at[0]) === s, 'the eye on the open side')
      assert.ok(r.end.take === 'coverStand' && r.end.at[0] * s < 11, 'and back behind it')
    }
    const low = go({ blocks: [LOW], keys: press(1, [(s) => s.t < 1, 'KeyW']), each: (q, c) => { c.me.raises = q.t > 3 && q.t < 4 }, seconds: 6 }), up = low.rows.filter((q) => q.t > 3.6 && q.t < 4)
    assert.ok(up.every((q) => q.take === 'coverOut' && !q.low && Math.abs(q.at[0]) < 1 && round(q.yaw, 0) < 5), 'over a low one: up where it is')
    assert.ok(low.end.take === 'coverLow' && low.end.low, 'and down again')
    assert.ok(up.at(-1).eye > low.end.eye + 3, 'the eye with it')
  }
  for (const [what, keys] of [['Cover again', [within(3, 3.05), 'KeyQ']], ['going away from it', [within(3, 4), 'KeyS']]]) {
    const r = go({ blocks: [WALL], keys: press(1, [(s) => s.t < 1, 'KeyW'], keys), seconds: 5 })
    assert.equal(r.end.take, null, `${what} lets go of it`)
  }
  {
    // Held from before the press the same way is no going away: cover behind one is reached with the back to it, and kept.
    const r = go({ blocks: [[-60, 0, -29, 60, 40, -26]], keys: press(0.5, [(s) => s.t > 0.4, 'KeyW']), seconds: 3 })
    assert.equal(r.end.take, 'coverStand', 'a wall behind one is taken, the way ahead still held')
  }
  {
    const r = go({ blocks: [LOW], keys: press(1, [(s) => s.t < 1, 'KeyW'], [within(3, 3.1), 'Space']), seconds: 6 })
    console.log(`  Space behind a low one: ${r.did.join(', ')}; ends at ${r.end.at[2].toFixed(0)}`)
    assert.ok(r.did.some((d) => d?.startsWith('vault')) && r.end.at[2] > 44 && Math.abs(r.end.at[1]) < 1, 'over it, by the move there is for that')
  }
  {
    // Shot away, it holds nobody.
    const r = go({ blocks: [WALL], keys: press(1, [(s) => s.t < 1, 'KeyW']), each: (q, c) => { if (q.t > 3 && !c.gone) { c.gone = true; c.put([WALL], 0) } }, seconds: 5 })
    assert.ok(r.rows.find((q) => q.t > 2.9).take === 'coverStand' && r.end.take === null && Math.abs(r.end.at[1]) < 0.5, 'and leaves them standing there')
    assert.ok(r.rows.find((q) => q.t > 3.25).take === null, 'within a quarter of a second')
  }
  {
    // A post, a kerb and a window are nothing to be behind; past a drop nobody goes.
    for (const [what, blocks] of [['a post', [[-1, 0, 20, 1, 40, 22]]], ['a kerb', [[-60, 0, 20, 60, 4, 60]]], ['a railing at the chest', [[-60, 10, 20, 60, 12, 21]]]]) {
      const r = go({ blocks, keys: press(0.5), seconds: 1.5 })
      assert.ok(r.did.every((d) => !d), `${what} is no cover`)
    }
    const c = course({ takes: RULED, own }); c.put([[-60, 0, 20, 60, 30, 22]], 11)
    for (let i = 0; i < 60; i++) c.step(i === 30 ? ['KeyQ'] : [])
    assert.equal(c.me.climbing, null, 'nor is a window')
  }
  {
    // Low where it was tall: down before the head shows.
    const r = go({ blocks: [[-60, 0, 40, 6, 40, 44], [6, 0, 40, 60, 10, 44]], keys: press(1, [(s) => s.t < 1, 'KeyW'], [within(1.8, 6), 'KeyD']), seconds: 5 })
    const down = r.rows.find((q) => q.take?.startsWith('coverLow'))
    console.log(`  a tall wall that goes on low: ${r.did.join(', ')}; down at ${down?.at[0].toFixed(1)} of 6`)
    assert.ok(down && down.at[0] < 6, 'down before its end')
  }
  {
    // A car: behind it as it stands, and on one's feet in the road when it goes.
    const rows = outline('valor_duelist'), drives = (t) => (t < 3 ? 0 : (t - 3) ** 2 * 20)
    const cars = (t) => [{ rows, at: [0, 0, 40 + 0], heading: Math.PI / 2, vel: 0, x: drives(t) }].map(({ x, ...c }) => ({ ...c, at: [x, 0, 50], vel: t < 3 ? 0 : (t - 3) * 40 }))
    const r = go({ cars, keys: press(1, [(s) => s.t < 0.8, 'KeyW']), seconds: 5 }), held = r.rows.filter((q) => q.t > 2 && q.t < 3)
    const beside = held.at(-1), on = onCar(beside.at, { at: [0, 0, 50], heading: Math.PI / 2 })
    console.log(`  a car: ${r.did.join(', ')}; ${Math.abs(on[2]).toFixed(1)} from its middle`)
    assert.ok(held.every((q) => q.take === 'coverLow'), 'down behind it')
    assert.ok(r.end.take === null && Math.abs(r.end.at[1]) < 0.5, 'and left where they are when it drives off')
    assert.ok(Math.abs(r.end.at[0]) < 15, 'not taken along')
  }
  {
    // A car's corners are round: a key held along it goes round one as far as the key still goes along, and never counts as going away.
    const rows = outline('valor_duelist')
    for (const heading of [0, 0.35, -0.35, Math.PI, Math.PI + 0.35, Math.PI - 0.35]) for (const key of ['KeyD', 'KeyA']) {
      const r = go({ cars: () => [{ rows, at: [0, 0, 60], heading, vel: 0 }], keys: press(1, [(s) => s.t < 0.8, 'KeyW'], [within(2, 8), key]), seconds: 8.5 }), after = r.rows.filter((q) => q.t > 2)
      console.log(`  along a car's ${heading > 1 ? 'nose' : 'tail'}, ${deg(heading) % 180} round, by ${key}: ends at ${r.end.at.map((v) => v.toFixed(0)).join(', ')}, facing ${deg(r.end.yaw)}`)
      assert.ok(after.every((q) => q.take?.startsWith('cover')), `held to the end by ${key} it is still in cover`)
      const away = go({ cars: () => [{ rows, at: [0, 0, 60], heading, vel: 0 }], keys: press(1, [(s) => s.t < 0.8, 'KeyW'], [within(2, 5), key], [within(5.5, 6.5), 'KeyS']), seconds: 7 })
      assert.equal(away.end.take, null, 'and going away asked anew lets go')
    }
  }
  {
    // Struck, it lets go like any other move.
    const r = go({ blocks: [WALL], keys: press(1, [(s) => s.t < 1, 'KeyW']), each: (q, c) => { if (q.t > 3 && !c.hit) { c.hit = true; c.me.push([0, 10, -40]) } }, seconds: 4.5 })
    assert.equal(r.end.take, null, 'a blow ends it')
  }
  // What the others are told: which take and how far into it, and never a vault.
  const told = go({ blocks: [LOW], keys: press(1, [(s) => s.t < 1, 'KeyW']), seconds: 12 }).rows.filter((q) => q.take === 'coverLow')
  assert.ok(told.every((q) => q.doings.climbing?.take === 'coverLow' && !q.doings.vaulting && q.doings.crouching && q.doings.climbing.t <= 60), 'others are told a time they can be told')
  assert.ok(told.every((q, i) => !i || q.doings.climbing.t > told[i - 1].doings.climbing.t), 'and it goes on, not back to the start of the clip')
}
// At 20 frames a second the same.
for (const fps of [20, 144]) {
  const r = run({ fps, blocks: [WALL], keys: press(1, [(s) => s.t < 1, 'KeyW'], [within(2, 4), 'KeyD']), seconds: 5 })
  assert.ok(r.end.take === 'coverStand' && Math.abs(40 - r.end.at[2] - COVER.out.tall) < 0.4 && r.end.at[0] > 8, `at ${fps} frames a second as well`)
}
console.log('cover: all held')
