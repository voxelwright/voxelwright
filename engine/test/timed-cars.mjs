// The cars of a shared world are drawn at the pace they go (#2387). The world steps every 16 ms and a page is told where
// each body is about thirty times a second, as of a step on the server's clock; a real line brings that unevenly. The page
// put each body where it was said to be as it came: thirty uneven steps a second, and a stop for every late packet. Here
// one world's bodies are told over lines played by hand from seeds, and body-track.ts draws them at 60 Hz: a car someone
// else drives, a little in the past, and the car driven here, with no delay beside the line's. The old rule (drawn as it
// comes) is run over the very same lines beside it, and must fail. No network, no clock, the same every run.
//
//   node --test test/timed-cars.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AHEAD, asOf, bodyLine, MOST } from '../page/body-track.ts'
import { personTrack } from '../page/person-track.ts'
import { leftOver, SOLVED } from '../rules/sampled.mjs'

const random = (seed) => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
/** Ms, and cells in a metre. The server's clock at the start is such that its low 32 bits run over on the way. */
const FRAME = 1000 / 60, STEP = 16, EVERY = 28, M = 10, START = 420 * 2 ** 32 - 3000, WRONG = 4
/** One way over a line, as timed-people.mjs has it: a lost packet holds up all behind it. */
const way = (next, { trip, jitter = 0, loss = 0 }) => {
  let free = 0
  return (at) => (free = Math.max(free, at + trip / 2 + (next() * 2 - 1) * jitter + (next() < loss ? trip + 150 : 0)))
}
const LINES = {
  'clean, 60 ms': { trip: 60 },
  'clean, 150 ms': { trip: 150 },
  '60 ms, ±15 ms': { trip: 60, jitter: 15 },
  '150 ms, ±15 ms': { trip: 150, jitter: 15 },
  '60 ms, ±15 ms, 1% lost': { trip: 60, jitter: 15, loss: 0.01 },
  '150 ms, ±15 ms, 1% lost': { trip: 150, jitter: 15, loss: 0.01 },
}
const SEEDS = [1, 2, 3, 4, 5], V = 30 * M
const share = (list, q) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))]
const facing = (yaw) => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)], yawOf = (q) => 2 * Math.atan2(q[1], q[3]), wrap = (a) => a - Math.round(a / (2 * Math.PI)) * 2 * Math.PI
/** A car of 4.2 by 1 by 1.8 m, its nose to +x. */
const SIZE = [42, 10, 18], COM = [21, 4, 9], CAR = { size: SIZE, com: COM }

/**
 * Plays `s` seconds of a car: `where(ms)` is { at: [x, y, z], yaw }, or null where it is told of no more. Answers with each
 * frame of three ways to draw it: as it was, as another's car, as one's own. `seen`: the first solid x the page knows of.
 * `seat`: where in it someone sits, told ten times a second. `whole` false: told as of now, not of the solver's last step. `drives(ms)`: whether the last is driven here. `ran()`: how long after its frame the page's code runs, ms.
 */
function play(line, where, s, { seed = 1, wall = Infinity, seen = wall, seat, whole = true, ran = () => 0, by = asOf, drives = () => true } = {}) {
  const next = random(seed), down = way(next, line), due = []
  let sent = -Infinity, there = -Infinity
  let owed = 0, solved = 0, took = 0
  for (let now = (seed * 7) % STEP, i = 0; now < s * 1000; now += took, i++) {
    // The solver goes on in whole steps of 1/120 s, and what it tells is as of the last of them (world.mjs). A timer of 16 ms comes a little late.
    const steps = Math.floor((owed + took / 1000) / SOLVED + 1e-9)
    owed = leftOver(owed, took / 1000, steps); solved = i ? solved + steps * SOLVED * 1000 : now
    const t = Math.round(whole ? now - owed * 1000 : now)
    took = STEP + next()
    const p = where(solved), carried = seat && t - there >= 100 - STEP / 2
    if (carried) there = t
    if (now - sent < EVERY && !carried) continue
    const at = down(now)
    if (now - sent >= EVERY) { sent = now; due.push({ at, t, p }) }
    if (carried) due.push({ at, t, who: { by: 'ada', name: 'Ada', at: seat(p), yaw: -p.yaw, seat: false, t: START + t, n: i + 1, riding: 'car' } })
  }
  const world = bodyLine((x) => x >= seen), theirs = world.track(), mine = world.track()
  const riders = seat ? [personTrack(), personTrack(), personTrack()] : [], out = { was: [], theirs: [], mine: [] }
  let i = 0, was = null
  for (let t = 0; t < s * 1000; t += FRAME) {
    for (; i < due.length && due[i].at <= t; i++) {
      const { t: of, p, who, at } = due[i], clock = START + at + WRONG
      if (who) { for (const r of riders) r.hear(who, clock); continue }
      world.told((START + of) >>> 0, clock)
      if (!p) continue
      was = { pos: p.at, rot: facing(p.yaw) }
      theirs.hear(was.pos, was.rot); mine.hear(was.pos, was.rot)
    }
    if (!was) continue
    const late = ran(), clock = by(START + t + late + WRONG, t + late, t)
    world.draw(clock); theirs.draw(false, CAR); mine.draw(drives(t), CAR)
    const note = (list, { pos, rot }, r, at) => {
      r?.draw(clock, FRAME / 1000, at)
      const seated = r && seat({ at: pos, yaw: yawOf(rot) })
      list.push({ t, at: [...pos], yaw: yawOf(rot), ...(r ? { off: Math.hypot(r.at[0] - seated[0], r.at[2] - seated[2]), faces: Math.abs(wrap(r.yaw + yawOf(rot))) } : {}) })
    }
    note(out.was, was, riders[0]); note(out.theirs, theirs, riders[1], theirs); note(out.mine, mine, riders[2], mine)
  }
  return { ...out, world }
}
const WAYS = ['was', 'theirs', 'mine'], NAMES = { was: 'before     ', theirs: 'another\'s  ', mine: 'your own   ' }
const each = (f) => Object.fromEntries(WAYS.map((k) => [k, f(k)]))

for (const [name, line] of Object.entries(LINES)) test(`a straight at 30 m/s: ${name}`, (t) => {
  const pace = each(() => []), late = each(() => [])
  for (const seed of SEEDS) {
    const r = play(line, (ms) => ({ at: [V * ms / 1000, 0, 0], yaw: 0 }), 40, { seed })
    for (const k of WAYS) { const on = r[k].filter((f) => f.t > 2000); on.forEach((f, i) => { late[k].push(f.t - f.at[0] / V * 1000); if (i) pace[k].push((f.at[0] - on[i - 1].at[0]) / (V * FRAME / 1000)) }) }
  }
  for (const k of WAYS) t.diagnostic(`${NAMES[k]} ${share(pace[k], 0.05).toFixed(2)}–${share(pace[k], 0.95).toFixed(2)} of its pace (1st to 99th ${share(pace[k], 0.01).toFixed(2)}–${share(pace[k], 0.99).toFixed(2)}), ${Math.round(share(late[k], 0.5))} ms behind the server, ${Math.round(share(late[k], 0.95))} at p95`)
  const within = (k) => share(pace[k], 0.05) >= 0.9 && share(pace[k], 0.95) <= 1.1
  assert.ok(!within('was'), 'the old rule passes too: this check says nothing')
  // (Where packets are lost nothing is known for a third of a second at a time: there it is to stand still less, and go on.)
  const stood = (k) => pace[k].filter((v) => v < 0.05).length / pace[k].length
  if (line.loss) assert.ok(stood('theirs') < stood('was') / 3 && stood('mine') < stood('was') / 3, 'it stands as often as it did')
  else assert.ok(within('theirs') && within('mine'), 'the pace is not theirs')
  for (const k of ['theirs', 'mine']) assert.ok(Math.min(...pace[k]) >= -0.02, `${k} goes back`)
  assert.ok(share(late.mine, 0.5) <= share(late.was, 0.5) + 5, 'your own car answers later')
  assert.ok(share(late.theirs, 0.5) - line.trip / 2 < (line.jitter ? 100 : 60) && share(late.theirs, 0.95) - line.trip / 2 <= MOST, 'too far behind')
})

/** Drives on at `v` cells a second and turns at `rate` radians a second from `from` ms. */
const turning = (v, rate, from) => (ms) => {
  const s = Math.max(0, ms - from) / 1000, x = v * Math.min(ms, from) / 1000, a = rate * s
  return { at: [x + v / rate * Math.sin(a), 0, -v / rate * (1 - Math.cos(a))], yaw: a }
}
for (const [name, line] of Object.entries(LINES)) test(`a hard turn: ${name}`, (t) => {
  const rate = each(() => []), off = each(() => []), v = 15 * M, w = 1, r = v / w
  for (const seed of SEEDS) {
    const r_ = play(line, turning(v, w, 3000), 20, { seed })
    for (const k of WAYS) { const on = r_[k].filter((f) => f.t > 3600); on.forEach((f, i) => { off[k].push(Math.abs(Math.hypot(f.at[0] - v * 3, f.at[2] + r) - r)); if (i) rate[k].push(wrap(f.yaw - on[i - 1].yaw) / (w * FRAME / 1000)) }) }
  }
  for (const k of WAYS) t.diagnostic(`${NAMES[k]} turns at ${share(rate[k], 0.05).toFixed(2)}–${share(rate[k], 0.95).toFixed(2)} of its rate, ${(share(off[k], 0.95) * 10).toFixed(1)} cm off its line at p95`)
  for (const k of ['theirs', 'mine']) assert.ok((line.loss || (share(rate[k], 0.05) >= 0.9 && share(rate[k], 0.95) <= 1.1)) && share(off[k], 0.95) < (line.loss ? 1.5 : 1), `${k} does not turn evenly`)
})

for (const [name, line] of Object.entries(LINES)) test(`a wall at 30 m/s, and a stop: ${name}`, (t) => {
  const into = each(() => []), over = each(() => []), end = each(() => []), quit = each(() => [])
  for (let seed = 1; seed <= 60; seed++) {
    // Its nose is at the wall after about three seconds, and it stands there: told of for another second, or no more.
    const nose = SIZE[0] - COM[0], wall = 921 + seed * 4, x = wall - nose
    const w = play(line, (ms) => ({ at: [Math.min(x, V * ms / 1000), 0, 0], yaw: 0 }), 5, { seed, wall })
    // Braked at 8 m/s² to a stand; two steps later nobody is told of it any more, and the frames go on without it.
    const b = 8 * M, from = 2500 + seed * 13, stop = from + V / b * 1000, rest = V * from / 1000 + V * V / 2 / b
    const s = play(line, (ms) => (ms > stop + 2 * STEP ? null : { at: [ms < from ? V * ms / 1000 : rest - b / 2 * (Math.max(0, stop - ms) / 1000) ** 2, 0, 0], yaw: 0 }), 9, { seed })
    for (const k of WAYS) {
      into[k].push(Math.max(...w[k].map((f) => f.at[0])) - x); end[k].push(Math.abs(w[k].at(-1).at[0] - x))
      over[k].push(Math.max(...s[k].map((f) => f.at[0])) - rest); quit[k].push(Math.abs(s[k].at(-1).at[0] - rest))
    }
  }
  const mm = (x) => (x * 100).toFixed(1)
  for (const k of WAYS) t.diagnostic(`${NAMES[k]} ${mm(Math.max(...into[k]))} mm into the wall at most, ${mm(Math.max(...over[k]))} mm past where it stopped at most`)
  assert.ok(Math.max(...into.theirs) < 1e-6 && Math.max(...over.theirs) < 1e-6, 'another\'s car is drawn where it never was')
  assert.ok(Math.max(...into.mine) <= 1, 'your own car goes into the wall')
  assert.ok(Math.max(...over.mine) <= 0.15, 'your own car goes past where it stopped')
  for (const k of ['theirs', 'mine']) assert.ok(Math.max(...end[k], ...quit[k]) < 0.01, `${k} does not come to rest where it is`)
})

test('put somewhere else, or on its wheels again, it is there in one frame', (t) => {
  for (const [name, line] of Object.entries(LINES)) for (let seed = 1; seed <= 20; seed++) {
    const r = play(line, (ms) => (ms < 3000 ? { at: [V * ms / 1000, 0, 0], yaw: 0 } : { at: [5000, 40, -9000 + V * (ms - 3000) / 1000], yaw: 2 }), 6, { seed })
    for (const k of ['theirs', 'mine']) {
      assert.equal(r[k].filter((f) => f.at[0] > 960 && Math.hypot(f.at[0] - 5000, f.at[1] - 40) > 1).length, 0, `${name}: ${k} is seen on the way`)
      const first = r[k].find((f) => f.at[0] > 1000).t
      assert.equal(first, r.was.find((f) => f.at[0] > 1000).t, `${name}: ${k} is there later than it was heard`)
    }
    // Turned over where it lies.
    const f = play(line, (ms) => ({ at: [100, ms < 3000 ? 4 : 9, 0], yaw: ms < 3000 ? 0 : 3 }), 5, { seed })
    for (const k of ['theirs', 'mine']) assert.ok(f[k].every((q) => q.yaw < 0.01 || q.yaw > 2.99), `${name}: ${k} is seen turning over`)
  }
})

for (const [name, line] of Object.entries(LINES)) test(`whoever rides is on their seat: ${name}`, (t) => {
  const seat = ({ at, yaw }) => [at[0] - 3 * Math.cos(yaw) + 4 * Math.sin(yaw), at[1], at[2] + 3 * Math.sin(yaw) + 4 * Math.cos(yaw)]
  const off = each(() => []), hit = each(() => []), faces = each(() => [])
  for (const seed of SEEDS) {
    const r = play(line, turning(15 * M, 1, 3000), 20, { seed, seat }), w = play(line, (ms) => ({ at: [Math.min(1000, V * ms / 1000), 0, 0], yaw: 0 }), 5, { seed, seat, wall: 1021 })
    for (const k of WAYS) { off[k].push(...r[k].filter((f) => f.t > 2000).map((f) => f.off)); hit[k].push(...w[k].filter((f) => f.t > 2000).map((f) => f.off)); faces[k].push(...r[k].filter((f) => f.t > 2000).map((f) => f.faces)) }
  }
  for (const k of WAYS) t.diagnostic(`${NAMES[k]} ${(share(off[k], 0.5) * 10).toFixed(1)} cm from the seat, ${(share(off[k], 0.95) * 10).toFixed(1)} at p95, ${(Math.max(...off[k]) * 10).toFixed(1)} at most; ${(Math.max(...hit[k]) * 10).toFixed(1)} at most as it hits a wall`)
  assert.ok(share(off.was, 0.5) > 1, 'the old rule passes too: this check says nothing')
  for (const k of ['theirs', 'mine']) assert.ok(Math.max(...off[k], ...hit[k]) < 0.1, `${k}: they are off their seat`)
  for (const k of ['theirs', 'mine']) assert.ok(Math.max(...faces[k]) < 0.01, `${k}: they look another way`)
})

test('getting in and out goes over without a jump', (t) => {
  for (const [name, line] of Object.entries(LINES).filter(([, l]) => !l.loss)) {
    const pace = []
    for (const seed of SEEDS) {
      const { mine } = play(line, (ms) => ({ at: [V * ms / 1000, 0, 0], yaw: 0 }), 12, { seed, drives: (ms) => ms > 4000 && ms < 8000 })
      mine.forEach((f, i) => { if (f.t > 3000) pace.push((f.at[0] - mine[i - 1].at[0]) / (V * FRAME / 1000)) })
    }
    t.diagnostic(`${name}: ${Math.min(...pace).toFixed(2)}–${Math.max(...pace).toFixed(2)} of its pace, every frame`)
    assert.ok(Math.min(...pace) > 0.4 && Math.max(...pace) < 1.6, `${name}: it jumps`)
  }
})

test('a hit on what the page does not look for, another car: how far into it, and back', (t) => {
  for (const [name, line] of Object.entries(LINES)) {
    const into = []
    for (let seed = 1; seed <= 60; seed++) {
      const x = 900 + seed * 4, { mine } = play(line, (ms) => ({ at: [Math.min(x, V * ms / 1000), 0, 0], yaw: 0 }), 5, { seed })
      into.push(Math.max(...mine.map((f) => f.at[0])) - x)
      assert.ok(Math.abs(mine.at(-1).at[0] - x) < 0.01, `${name}: it does not come back`)
    }
    t.diagnostic(`${name}: ${(share(into, 0.5) / M).toFixed(2)} m into it, ${(Math.max(...into) / M).toFixed(2)} at most`)
    assert.ok(Math.max(...into) <= 26, `${name}: further than ${AHEAD} ms at its speed, and a frame`)
  }
})

test('a car cut or weighed again under its own id stays where it is drawn', () => {
  const world = bodyLine(), car = world.track(), yaw = Math.PI / 2, clock = START
  let x = 0, drawn = 0, middle = 0
  for (let i = 0; i < 120; i++) {
    const t = i * FRAME, at = clock + t
    if (i === 60) { car.shift(5, 0, 0); middle = -5 }
    // Its nose is to -z: what is 5 forward in it is 5 along -z.
    if (i % 2 === 0) { world.told(at >>> 0, at + 30); car.hear([V * t / 1000, 0, middle], facing(yaw)) }
    world.draw(at + 30); car.draw(false)
    if (i > 30) { assert.ok(Math.abs(car.pos[2] - middle) < 1e-6, `its middle is at ${car.pos[2]}`); assert.ok(Math.abs(car.pos[0] - x - V * FRAME / 1000) < 0.5, 'it jumps') }
    x = car.pos[0]; drawn++
  }
  assert.equal(drawn, 120)
})

test('drawn by the time of the frame, and not by when the page\'s code ran', (t) => {
  // On a real page driving a car it ran 0.3 to 4.2 ms after the frame's time.
  const pace = (by) => {
    const out = []
    for (const seed of SEEDS) { const next = random(seed + 99), { mine } = play(LINES['60 ms, ±15 ms'], (ms) => ({ at: [V * ms / 1000, 0, 0], yaw: 0 }), 40, { seed, by, ran: () => 0.3 + next() * 3.9 }); mine.forEach((f, i) => { if (f.t > 2000) out.push((f.at[0] - mine[i - 1].at[0]) / (V * FRAME / 1000)) }) }
    return [share(out, 0.05), share(out, 0.95)]
  }
  const is = pace(asOf), was = pace((clock) => clock)
  t.diagnostic(`by when it ran ${was.map((v) => v.toFixed(2)).join('–')} of its pace, by the frame ${is.map((v) => v.toFixed(2)).join('–')}`)
  assert.ok(was[0] < 0.9 && was[1] > 1.1, 'by when it ran is as even: this check says nothing')
  assert.ok(is[0] > 0.95 && is[1] < 1.05)
})

test('told as of the solver\'s last whole step, and not as of now', (t) => {
  const pace = (whole) => {
    const out = []
    for (const seed of SEEDS) { const { theirs } = play(LINES['clean, 60 ms'], (ms) => ({ at: [V * ms / 1000, 0, 0], yaw: 0 }), 40, { seed, whole }); theirs.forEach((f, i) => { if (f.t > 2000) out.push((f.at[0] - theirs[i - 1].at[0]) / (V * FRAME / 1000)) }) }
    return [share(out, 0.05), share(out, 0.95)]
  }
  const is = pace(true), was = pace(false)
  t.diagnostic(`told as of now ${was.map((v) => v.toFixed(2)).join('–')} of its pace, as of the step ${is.map((v) => v.toFixed(2)).join('–')}`)
  assert.ok(was[1] - was[0] > 3 * (is[1] - is[0]), 'as of now is as even: this check says nothing')
  assert.ok(is[0] > 0.95 && is[1] < 1.05)
  assert.equal(leftOver(0.004, 0, 0), 0)
  assert.ok(leftOver(1, 0.016, 0) <= SOLVED)
})

// Told by hand: `say(t, took, at, yaw)` is one frame of places, as of `t` and heard `took` ms later (no place: the car is not in it), and `show(ms, own)` a frame drawn.
function hand(solid) {
  const world = bodyLine(solid), car = world.track()
  return {
    world, car,
    say(t, took, at, yaw = 0) { world.told((START + t) >>> 0, START + t + took); if (at) car.hear(at, facing(yaw)) },
    // What the page draws the body by is its `born`. (Its `cell` is 0 while the fine mesh of a car is drawn for it, and a wall was looked for from its middle.)
    show(ms, own, piece = { cell: 0, born: CAR }) { world.draw(START + ms); car.draw(own, piece.born); return [...car.pos] },
  }
}

test('nothing newer comes and a wall is near: it stops there, driven or just got out of', () => {
  for (const out of [Infinity, 32]) {
    const nose = SIZE[0] - COM[0], last = 990, wall = V * last / 1000 + nose + 1, h = hand((x) => x >= wall)
    for (let t = 0; t <= last; t += 33) { h.say(t, 0, [V * t / 1000, 0, 0]); h.show(t, true) }
    let most = -Infinity
    for (let ms = 8; ms < 400; ms += 8) most = Math.max(most, h.show(last + ms, ms < out)[0] + nose - wall)
    assert.ok(most <= 1e-6, `${out < 400 ? 'got out: ' : ''}${most.toFixed(2)} cells into it`)
  }
})

test('one packet held up is no clock that was set, and all of them for a while is', () => {
  const h = hand()
  let was = 0, t = 0
  const next = (ms) => { const x = h.show(ms, true)[0], by = x - was; was = x; return by }
  for (; t <= 2000; t += 32) { h.say(t, 60, [V * t / 1000, 0, 0]); next(t + 60); next(t + 76) }
  // The next comes 480 ms late, and the one from 480 ms after it 16 ms behind it.
  const steps = []
  for (let ms = t + 60; ms < t + 480; ms += 16) steps.push(next(ms))
  h.say(t, 480, [V * t / 1000, 0, 0]); steps.push(next(t + 480))
  h.say(t + 480, 16, [V * (t + 480) / 1000, 0, 0]); steps.push(next(t + 496))
  assert.ok(h.world.own < 62, `its delay went to ${h.world.own}`)
  assert.ok(Math.min(...steps) > -0.5 && Math.max(...steps) < 30, `from ${Math.min(...steps).toFixed(1)} to ${Math.max(...steps).toFixed(1)} cells in a frame`)
  for (t += 512; t < 5000; t += 32) { h.say(t, 700, [V * t / 1000, 0, 0]); next(t + 700); next(t + 716) }
  assert.ok(Math.abs(h.world.own - 700) < 1, `it waits ${h.world.own} ms on a clock that is 640 out`)
})

test('the server\'s clock is set forward: it is drawn no later for it', () => {
  const h = hand(), lag = (ms) => ms - h.show(ms, true)[0] / V * 1000
  let was = 0
  for (let t = 0; t <= 4000; t += 32) { const set = t > 2000 ? 300 : 0; h.say(t + set, 60 - set, [V * t / 1000, 0, 0]); const l = lag(t + 60); lag(t + 76); if (t < 2000) was = l; else if (t > 2100) assert.ok(l < was + 20, `${Math.round(l - was)} ms more, ${t - 2000} ms after`) }
})

test('one that comes down lands on the ground, and goes on along it', () => {
  const h = hand((_, y) => y < 0), last = 990, at = (t) => [V * t / 1000, COM[1] + 1 + 100 * (last - t) / 1000, 0]
  for (let t = 0; t <= last; t += 33) { h.say(t, 0, at(t)); h.show(t, true) }
  let low = Infinity, on = 0
  for (let ms = 8; ms <= 80; ms += 8) { const p = h.show(last + ms, true); low = Math.min(low, p[1] - COM[1]); on = p[0] - at(last)[0] }
  assert.ok(low >= -1e-6, `${(-low).toFixed(2)} cells into the ground`)
  assert.ok(on > V * 0.07, 'it stops where it lands')
})

test('the car driven here is cut: its new middle is where the old one says', () => {
  const h = hand(), yaw = Math.PI / 2, steps = []
  let middle = 0, was = 0
  for (let t = 0, i = 0; t < 2000; t += 33, i++) {
    if (i === 30) { h.car.shift(5, 0, 0); middle = -5 }
    h.say(t, 30, [V * t / 1000, 0, middle], yaw)
    for (const ms of [30, 46.5]) { const p = h.show(t + ms, true); if (i > 5) { steps.push(p[0] - was); assert.ok(Math.abs(p[2] - middle) < 1e-3, `its middle is ${(p[2] - middle).toFixed(2)} cells off`) } was = p[0] }
  }
  assert.ok(Math.min(...steps) > 0.8 * V * 0.0165 && Math.max(...steps) < 1.2 * V * 0.0165)
})

const SEAT = [-3, 0, 4]
const rides = (n, t, at, yaw = 0) => { const q = facing(yaw), c = 1 - 2 * q[1] ** 2, s = 2 * q[1] * q[3]; return { by: 'ada', name: 'Ada', at: [at[0] + SEAT[0] * c + SEAT[2] * s, at[1], at[2] - SEAT[0] * s + SEAT[2] * c], yaw: -yaw, seat: false, t: START + t, n, riding: 'car' } }
const offSeat = (car, who) => { const yaw = yawOf(car.rot), at = rides(0, 0, car.pos, yaw).at; return [Math.hypot(who.at[0] - at[0], who.at[2] - at[2]), Math.abs(wrap(who.yaw + yaw))] }

test('first told between two places of a car that stopped, a rider is on their seat once it is known', () => {
  for (const more of [true, false]) {
    const h = hand(), who = personTrack(), stop = 1100, at = (t) => [V * Math.min(t, stop) / 1000, 0, 0]
    let n = 1, off = 0
    for (let t = 0; t <= 990; t += 33) h.say(t, 30, at(t))
    h.say(1290, 30, at(1290)); who.hear(rides(n++, 1190, at(1190)), START + 1320)
    for (let ms = 1320; ms < 4000; ms += 16) {
      // The car is told of no more; whoever sits in it is, or is not.
      if (more && (ms - 1320) % 96 === 80) who.hear(rides(n++, ms - 30, at(ms)), START + ms)
      h.show(ms, false); who.draw(START + ms, 0.016, h.car); off = offSeat(h.car, who)[0]
      if (more && ms > 1320 + 400) assert.ok(off < 0.01, `${off.toFixed(1)} cells off it, ${ms - 1320} ms after`)
    }
    assert.ok(off < 0.01, `${off.toFixed(1)} cells off it at the end`)
  }
})

test('the car is put the other way round, and whoever rides looks its way at once', () => {
  const h = hand(), who = personTrack()
  let n = 1
  for (let t = 0; t < 2000; t += 32) {
    const yaw = t < 1000 ? 0 : Math.PI, at = [500, 0, 0]
    h.say(t, 30, at, yaw)
    if (t % 96 === 64) who.hear(rides(n++, t, at, yaw), START + t + 30)
    for (const ms of [30, 46]) { h.show(t + ms, false); who.draw(START + t + ms, 0.016, h.car); if (t > 200) { const [off, faces] = offSeat(h.car, who); assert.ok(off < 0.01 && faces < 0.01, `${off.toFixed(1)} cells off, ${faces.toFixed(2)} radians round, ${t - 1000} ms after`) } }
  }
})
