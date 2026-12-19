// The intro's camera and clock by their rules, without a GPU or a page (#1972, intro/director.ts): when the player has
// the wheel, that slow motion always ends, and what reduced motion turns off.
//
//   node test/intro-director.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createDirector, GAP_S, LATEST_S, MOMENTS, OPEN_S, OUT_S, SKIP_S, TITLE_S } from '../places/sf/intro/director.ts'
import { createSimClock } from '../../../engine/runtime/sim-clock.ts'

const FPS = 60
/** A page with a car going west at 95 mph, its driving camera 7 m behind it, and a clock the test turns by hand. */
function page({ reduced = false } = {}) {
  const clock = createSimClock(), timers = [], beats = [], seen = []
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const p = { clock, pose, beats, seen, ms: 0, x: 0, fov: 70, shot: null, title: null, reduced, car: true, pressed: null }
  const live = () => { pose.x = p.x + 7; pose.y = 3; pose.z = 0; pose.yaw = -Math.PI / 2; pose.pitch = -0.1 }
  const d = p.d = createDirector({
    pose, car: () => p.car ? { at: [p.x * 10, 10, 0], front: [-1, 0, 0] } : null,
    fov: () => p.fov, setFov: (v) => { p.fov = v }, shot: () => p.shot, setShot: (s) => { p.shot = s },
    setRate: (v) => clock.setRate('intro', v), reduced: () => p.reduced, title: (s) => { p.title = s; if (s) seen.push(s) },
    press: (fn) => { p.pressed = fn; return () => { p.pressed = null } },
    now: () => p.ms, later: (fn, ms) => { const t = { at: p.ms + ms, fn }; timers.push(t); return () => { timers.splice(timers.indexOf(t) >>> 0, 1) } },
    emit: (b) => beats.push(b.kind), freeze: () => p.frozen ?? null,
  })
  p.wait = (s) => { p.ms += s * 1000; for (const t of timers.filter((t) => t.at <= p.ms)) { const i = timers.indexOf(t); if (i >= 0) { timers.splice(i, 1); t.fn() } } }
  p.step = () => { p.wait(1 / FPS); p.x -= (42.5 / FPS) * clock.rate; live(); p.shot?.after(1 / FPS) }
  p.run = (s, each) => { for (let i = 0; i < Math.round(s * FPS); i++) { p.step(); each?.(i / FPS) } }
  p.hear = (kind, note) => d.hear({ t: 0, s: 0, kind, ...(note ? { note } : {}) })
  p.start = () => { p.hear('begun'); p.run(0.5); d.reveal() }
  p.atRest = (why) => {
    assert.equal(d.mode, 'idle', why); assert.equal(clock.getRate('intro'), 1, why); assert.equal(clock.rate, 1, why)
    assert.equal(p.fov, 70, why); assert.equal(p.shot, null, why)
  }
  return p
}

test('the car is driven for the player from before it is made until the open ends, and never past 5 s', () => {
  const p = page()
  assert.ok(p.d.holding(), 'asked as the car is made')
  p.start()
  let wheel = null
  p.run(6, (t) => { if (wheel === null && !p.d.holding()) wheel = t })
  assert.ok(wheel !== null && wheel <= LATEST_S && wheel > 3.5, `the wheel at ${wheel} s`)
  assert.ok(OPEN_S < LATEST_S)
  assert.deepEqual(p.beats, ['open'])
  p.atRest('after the open')
  assert.equal(p.title, null)
})

test('a page that stops drawing still gives the wheel back', () => {
  const p = page()
  p.start()
  p.run(1)
  p.wait(LATEST_S - 1)
  assert.ok(!p.d.holding())
  p.atRest('no frames')
})

test('a fresh press gives the wheel at once, and the eye comes in without a jump', () => {
  const p = page()
  p.start()
  p.run(1)
  assert.ok(p.d.holding())
  p.pressed()
  assert.ok(!p.d.holding(), 'on that frame')
  p.run(SKIP_S + 0.05)
  p.atRest('after a skip')
})

test('the take is one move: it never cuts, goes under the deck or looks back, and ends in the driving camera', () => {
  const p = page()
  p.start()
  p.run(0.1)
  let last = null, between = false
  p.run(OPEN_S, () => {
    const back = p.pose.x - p.x
    if (last !== null) assert.ok(Math.abs(back - last) < 0.6, `${Math.abs(back - last)} m in a frame`)
    last = back
    assert.ok(p.pose.y - 1 > 1, 'over the road')
    assert.ok(Math.cos(p.pose.yaw + Math.PI / 2) > 0.95, 'looking down the road')
    if (back > 14 && back < 17 && p.pose.y - 1 < 2) between = true
  })
  assert.ok(between, 'low between the cruisers, 14 m and 17 m back')
  assert.ok(Math.abs(p.pose.x - p.x - 7) < 1e-6)
})

test('the orange car is framed between both cruisers for at least 0.7 s, under the skyline (the script\'s picture)', () => {
  const p = page()
  p.start()
  p.run(0.1)
  let framed = 0
  p.run(TITLE_S, () => {
    const { pose } = p, tan = Math.tan(p.fov * Math.PI / 360)
    // Where a point over the road lands in a 16:9 picture: -1 to 1 each way. The car drives toward -x.
    const at = (behind, side, high) => {
      const dx = p.x + behind - pose.x, dz = side - pose.z, dy = 0.5 + high - pose.y
      const along = dx * Math.sin(pose.yaw) - dz * Math.cos(pose.yaw), across = dx * Math.cos(pose.yaw) + dz * Math.sin(pose.yaw)
      const deep = along * Math.cos(pose.pitch) + dy * Math.sin(pose.pitch), up = dy * Math.cos(pose.pitch) - along * Math.sin(pose.pitch)
      return deep < 1 ? null : [across / deep / tan / (16 / 9), up / deep / tan]
    }
    // The pack's gaps and lanes (features/intro.ts `clearPack`): 14 m and 17 m back, a lane either side.
    const a = at(14, -3.3, 0.7), b = at(17, 3.3, 0.7), car = at(0, 0, 0.6), sky = at(-2500, 0, 180)
    const inside = (q) => q && Math.abs(q[0]) < 0.8 && Math.abs(q[1]) < 0.8
    if (inside(a) && inside(b) && inside(car) && sky[1] < 0.8 && a[0] * b[0] < 0 && Math.min(Math.abs(a[0]), Math.abs(b[0])) > 0.24) framed += 1 / FPS
  })
  assert.ok(framed >= 0.7, `${framed.toFixed(2)} s`)
})

test('every moment slows the world or does not, takes a second or so, leaves the wheel alone and comes back to 1', () => {
  for (const [kind, m] of Object.entries(MOMENTS)) {
    const p = page()
    p.start(); p.run(6)
    p.hear(kind, 'ahead')
    let low = 1
    p.run(1.8, (t) => {
      assert.ok(!p.d.holding(), `${kind} took the wheel`)
      low = Math.min(low, p.clock.rate)
      assert.ok(Math.abs(Math.cos(p.pose.yaw + Math.PI / 2) - 1) < 1e-9, `${kind} turned the eye`)
      if (t > 1.6) p.atRest(kind)
    })
    assert.ok(Math.abs(low - m.rate) < 1e-9, `${kind} slowed to ${low}`)
    if (m.rate < 1) {
      assert.ok(m.hold + OUT_S <= 1.001, `${kind} lasts ${m.hold + OUT_S} s`)
      assert.ok(m.lift >= 0, `${kind} must not dip the eye below the driving camera while steering`)
    }
  }
})

test('whatever cuts a moment short puts the clock, the lens and the camera back on the spot', () => {
  for (const end of ['wreck', 'boxed', 'retry', 'delivered', 'failed']) {
    const p = page()
    p.start(); p.run(6); p.hear('clear'); p.run(0.3)
    assert.ok(p.clock.rate < 1 && p.fov !== 70)
    p.hear(end)
    p.atRest(end)
  }
  const cases = { skip: (p) => p.d.destroy(), 'the car gone': (p) => { p.car = false; p.step() }, 'no more frames': (p) => p.wait(3) }
  for (const [why, cut] of Object.entries(cases)) {
    const p = page()
    p.start(); p.run(6); p.hear('clear'); p.run(0.3); cut(p)
    p.atRest(why)
  }
  // 'escaped' is logged in the same tick as 'clear', and is not an end.
  const p = page()
  p.start(); p.run(6); p.hear('clear'); p.hear('escaped'); p.run(0.2)
  assert.ok(p.clock.rate < 1)
})

test('a camera someone else took is left to them', () => {
  const p = page(), other = { after() {} }
  p.start(); p.run(6); p.hear('clear'); p.run(0.2)
  p.shot = other
  p.wait(3)
  assert.equal(p.shot, other)
  assert.equal(p.clock.rate, 1)
  p.hear('cutoff')
  assert.equal(p.shot, other)
  assert.equal(p.clock.rate, 1)
})

test('moments keep their distance, the first smash only, and nothing for a load behind the car or a moved car', () => {
  const p = page()
  p.start(); p.run(6)
  p.hear('smash'); p.run(0.2); assert.ok(p.clock.rate < 1)
  p.run(2)
  p.hear('cutoff'); p.run(0.2); assert.equal(p.clock.rate, 1, 'too soon')
  p.run(GAP_S)
  p.hear('smash'); p.run(0.2); assert.equal(p.clock.rate, 1, 'a second smash')
  for (const [kind, note] of [['drop', 'behind'], ['drop'], ['jump', '2967 m, chase'], ['flank'], ['squeeze'], ['constructor']]) {
    p.hear(kind, note); p.run(0.2)
    p.atRest(kind)
  }
  p.hear('broke'); p.run(0.1)
  assert.ok(p.fov > 70 && p.clock.rate === 1, 'a lens kick')
  p.hear('cutoff'); p.run(0.1)
  assert.ok(p.clock.rate < 1, 'a slow moment goes over a lens kick')
  p.run(2); p.atRest('both')
})

test('a retry plays no open', () => {
  const p = page()
  p.start(); p.run(6)
  p.hear('retry'); p.hear('begun'); p.d.reveal()
  assert.ok(!p.d.holding())
  p.run(1)
  p.atRest('retry')
  assert.deepEqual(p.beats, ['open'])
})

test('reduced motion: the title and nothing else', () => {
  const p = page({ reduced: true })
  assert.ok(!p.d.holding())
  p.start()
  assert.ok(!p.d.holding())
  assert.deepEqual(p.seen, ['plain'])
  assert.deepEqual(p.beats, ['open'])
  p.atRest('no take')
  p.run(TITLE_S + 0.1)
  assert.equal(p.title, null)
  for (const kind of Object.keys(MOMENTS)) { p.hear(kind, 'ahead'); p.run(0.2); p.atRest(kind); p.run(GAP_S) }
})

test('whatever ends the title early takes it off the screen, with motion reduced too', () => {
  for (const reduced of [false, true]) for (const kind of ['wreck', 'boxed', 'retry']) {
    const p = page({ reduced })
    p.start()
    p.run(0.5)
    assert.ok(p.title, 'it is up')
    p.hear(kind)
    p.run(TITLE_S + 1)
    assert.equal(p.title, null, `${kind}, reduced ${reduced}`)
  }
})

test('the title and its bars stay under the HUD layer, so Skip and the captions are never covered', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const title = Number(read('../places/sf/intro/director-page.ts').match(/#bay-title \{[^}]*z-index:(\d+)/)?.[1])
  const hud = Number(read('../../../engine/page/index.html').match(/^ *#over \{[^}]*z-index: (\d+)/m)?.[1])
  assert.ok(title > 0 && title < hud, `title ${title}, HUD ${hud}`)
})

test('a frozen take keeps its title and its place for as long as a check looks, and plays out when let go', () => {
  const p = page()
  p.frozen = 1.6
  p.start()
  p.run(20)
  assert.equal(p.title, 'wide')
  assert.ok(p.d.holding())
  p.frozen = null
  p.run(0.1)
  assert.equal(p.title, null)
  p.atRest('let go')
})

test('the slow motion in the air is over by the landing of a 28 m/s jump (0.7 s of the world\'s time)', () => {
  const p = page()
  p.hear('air')
  let world = 0
  p.run(2, () => { if (p.clock.rate < 1) world += p.clock.rate / FPS })
  assert.ok(world > 0.2 && world < 0.7, `${world.toFixed(2)} s of the world`)
})

test('a load landing on a cruiser behind kicks the lens, and the world keeps its pace', () => {
  const p = page()
  p.hear('drop', 'behind')
  p.hear('caught')
  assert.equal(p.d.mode, 'beat')
  p.run(0.2)
  assert.ok(p.fov > 72, `lens ${p.fov}`)
  assert.equal(p.clock.rate, 1)
})
