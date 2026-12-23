// Someone else's walk is drawn at the pace they walk it (#2387). Where people are goes round about ten times a second,
// and a real line brings the tellings unevenly: some late, and after a lost packet several at once. The page went to
// each as it came, so a steady walk was seen to pulse, stop and sprint. Here one person's page tells a world where they
// are over one line, the world marks each place with its own time (rules/sampled.mjs) and tells it on over another, and
// presence.ts draws them at 60 Hz. The lines are played by hand from seeds: no network, no clock, the same every run.
// The old rule (go to the last place told, at 12 a second) is run over the very same lines beside it, and must fail.
//
//   node --test test/timed-people.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { blows } from '../rules/blows.mjs'
import { mark, markHeard, placed } from '../rules/sampled.mjs'
import { things as livingThings } from '../rules/things.mjs'

globalThis.location ??= { search: '?name=viewer', hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/' }
const { presence } = await import('../page/presence.ts')
const { personTrack } = await import('../page/person-track.ts')
const { runningAt, strideAt } = await import('../page/people.ts')

const random = (seed) => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const FRAME = 1000 / 60, M = 10
/** The server's clock when the scene starts, how far the walker's page's clock is from it, and how wrong this page has it (door-clock.ts), ms. */
const START = 1_800_000_000_000, THEIRS = -73_000, WRONG = 4
/**
 * One way over a line: when each of what is sent arrives, in order. A lost packet comes again about a round trip and
 * three more packets later, as was measured (gaps of up to 464 ms at 150 ms there and back), and all behind it waits.
 */
const way = (next, { trip, jitter = 0, loss = 0 }) => {
  let free = 0
  return (at) => (free = Math.max(free, at + trip / 2 + (next() * 2 - 1) * jitter + (next() < loss ? trip + 150 : 0)))
}

/** The page as it was: gone to the last place told at 12 a second. */
function eased() {
  let to = null, at = null
  return { hear(who) { to = who.at; at ??= [...to] }, draw(_, dt) { const k = 1 - Math.exp(-dt * 12); if (at) for (let a = 0; a < 3; a++) at[a] += (to[a] - at[a]) * k; return at && { at } } }
}
/** The page as it is: presence.ts with a line to a world, and nothing to draw on. */
function page() {
  let clock = 0
  const far = { me: 'viewer', here() {}, say() {}, clock: () => clock / 1000 }, folk = { from: [] }, every = globalThis.setInterval, mono = performance.now
  globalThis.setInterval = () => 0
  const others = presence(far, folk, { line: {}, heard() {} }, () => ({ at: [0, 0, 0], yaw: 0 }), new Set())
  globalThis.setInterval = every
  const as = (now, f) => { clock = now + WRONG; performance.now = () => now - START + 1000; try { return f() } finally { performance.now = mono } }
  return { hear: (who, now) => as(now, () => far.onhere(who)), draw: (now) => as(now, () => folk.from[0](null, 0)[0]), where: others.where }
}

/** Where the world has someone for whatever is shot at them: its own rule (rules/blows.mjs), over a core that only keeps where it put them. */
function body() {
  const at = [0, 0, 0], core = { living_ghost: () => 1, living_vanish() {}, living_place(_, x, y, z) { at[0] = x; at[1] = y; at[2] = z } }
  const rule = blows({ core: () => core, clock: () => 0, folk: new Map(), tell() {}, post() {}, told() {}, happen() {}, hear() {} })
  return { at, seen: rule.seen, track: rule.track }
}

/**
 * Plays a scene of `s` seconds: `where(ms)` is [x, y, z] in cells. Answers each frame of both: how long since the start
 * and where they were drawn, with a copy of what people.ts would be given. `riding(ms)` is what carries them, if anything:
 * then the world itself knows where they are, and marks it as it steps.
 */
function play(line, where, s, { seed = 1, yaw = () => 0, riding = () => null } = {}) {
  const next = random(seed), up = way(next, line), down = way(next, line)
  const p = { by: 'ada', at: [0, 0, 0], yaw: 0 }, events = []
  for (let t = (seed * 37) % 100; t < s * 1000; t += 100) {
    if (riding(t)) events.push({ at: t, thing: riding(t), t })
    else events.push({ at: up(t), t })
  }
  events.sort((a, b) => a.at - b.at)
  const due = events.map((e) => {
    p.at = where(e.t); p.yaw = yaw(e.t)
    const m = e.thing ? mark(p, START + e.at, e.thing) : markHeard(p, START + Math.round(e.at), Math.round(START + THEIRS + e.t))
    return { at: down(e.at), who: { by: 'ada', name: 'Ada', at: [...p.at], yaw: p.yaw, seat: false, t: m.t, n: m.n, ...(m.riding ? { riding: m.riding } : {}) } }
  })
  const run = (who) => {
    const out = [], hit = body()
    let i = 0, e = 0
    for (let t = 0; t < s * 1000; t += FRAME) {
      while (i < due.length && due[i].at <= t) { who.hear(due[i].who, START + due[i].at); i++ }
      for (; e < events.length && events[e].at <= t; e++) hit.seen({ by: 'ada', at: where(events[e].t), yaw: 0, riding: events[e].thing }, START + events[e].at)
      hit.track(START + t)
      const d = who.draw(START + t, FRAME / 1000)
      if (d) out.push({ t, lead: flat(hit.at, d.at), at: [...d.at], yaw: d.yaw, pace: d.pace, walking: d.walking, stride: d.stride, running: d.running })
    }
    return out
  }
  return { was: run(eased()), is: run(page()) }
}
const share = (list, q) => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))]
const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])

const LINES = {
  'clean, 60 ms': { trip: 60 },
  'clean, 150 ms': { trip: 150 },
  '60 ms, ±15 ms': { trip: 60, jitter: 15 },
  '150 ms, ±15 ms': { trip: 150, jitter: 15 },
  '60 ms, ±15 ms, 1% lost': { trip: 60, jitter: 15, loss: 0.01 },
  '150 ms, ±15 ms, 1% lost': { trip: 150, jitter: 15, loss: 0.01 },
}
/** Metres a second. */
const WALK = 1.4, RUN = 4.5, SEEDS = [1, 2, 3, 4, 5]

/** How steady a straight line at a constant speed is drawn, after the first 1.5 s: parts of the true speed, frames that went back, how far behind (ms). */
const steady = (frames, v) => {
  const on = frames.filter((f) => f.t > 1500), speeds = [], behind = [], lead = on.map((f) => f.lead)
  let back = 0
  for (let i = 1; i < on.length; i++) {
    const step = on[i].at[0] - on[i - 1].at[0]
    speeds.push(step / (v * M * FRAME / 1000)); if (step < -1e-6) back++
    behind.push(on[i].t - on[i].at[0] / (v * M) * 1000)
  }
  return { speeds, back, behind, lead }
}
for (const [name, line] of Object.entries(LINES)) for (const v of [WALK, RUN]) test(`${v} m/s in a straight line: ${name}`, (t) => {
  const all = { was: { speeds: [], behind: [], lead: [], back: 0 }, is: { speeds: [], behind: [], lead: [], back: 0 } }
  for (const seed of SEEDS) {
    const both = play(line, (ms) => [v * M * ms / 1000, 0, 0], 60, { seed })
    for (const k of ['was', 'is']) { const o = steady(both[k], v); all[k].speeds.push(...o.speeds); all[k].behind.push(...o.behind); all[k].lead.push(...o.lead); all[k].back += o.back }
  }
  const said = ({ speeds, behind, back, lead }) => `${share(speeds, 0.05).toFixed(2)}–${share(speeds, 0.95).toFixed(2)} of the true speed (1st to 99th ${share(speeds, 0.01).toFixed(2)}–${share(speeds, 0.99).toFixed(2)}), ${Math.round(share(behind, 0.5))} ms behind, ${Math.round(share(behind, 0.95))} at p95; aim ${(share(lead, 0.5) / M).toFixed(2)} m from where they are hit, ${(share(lead, 0.95) / M).toFixed(2)} at p95; ${back} frames back`
  t.diagnostic(`was ${said(all.was)}`)
  t.diagnostic(`is  ${said(all.is)}`)
  const within = ({ speeds }) => share(speeds, 0.05) >= 0.85 && share(speeds, 0.95) <= 1.15
  assert.ok(within(all.is), 'the pace is not theirs')
  assert.equal(all.is.back, 0, 'it goes back')
  // Hits are judged where the world has them: drawn later, they are to be led by more. A steady pace may cost 10 cm of that, against where they truly are as well.
  assert.ok(share(all.is.behind, 0.5) <= share(all.was.behind, 0.5) + 0.1 / v * 1000, 'too far behind')
  assert.ok(share(all.is.lead, 0.5) <= share(all.was.lead, 0.5) + 1, 'whoever aims at them has to lead by more')
  if (name === 'clean, 150 ms') assert.ok(share(all.is.behind, 0.95) < 350, 'too far behind')
  assert.ok(!within(all.was), 'the old rule passes too: this check says nothing')
})

for (const [name, line] of Object.entries(LINES)) test(`stopping and turning a corner: ${name}`, (t) => {
  for (const v of [WALK, RUN]) {
    const over = [], wide = [], rest = [], wasWide = []
    for (let seed = 1; seed <= 60; seed++) {
      const end = 5000 + seed * 13, far = v * M * end / 1000
      const { is } = play(line, (ms) => [v * M * Math.min(ms, end) / 1000, 0, 0], 8, { seed })
      over.push(Math.max(...is.map((f) => f.at[0])) - far); rest.push(Math.abs(is.at(-1).at[0] - far))
      assert.ok(is.at(-1).walking < 0.05, 'it stands')
      const c = play(line, (ms) => { const d = v * M * ms / 1000; return d < far ? [d, 0, 0] : [far, 0, d - far] }, 8, { seed, yaw: (ms) => (ms < end ? Math.PI / 2 : Math.PI) })
      /** How far off the way they went (east, then south). */
      const off = (frames) => Math.max(...frames.filter((f) => f.t > 1500).map((f) => Math.min(Math.hypot(Math.max(0, f.at[0] - far), f.at[2]), Math.hypot(f.at[0] - far, Math.min(0, f.at[2])))))
      wide.push(off(c.is)); wasWide.push(off(c.was))
    }
    const cm = (x) => `${(x * 10).toFixed(1)} cm`
    t.diagnostic(`${v} m/s: ${cm(share(over, 0.5))} past where they stopped, ${cm(share(over, 0.9))} at p90, ${cm(Math.max(...over))} at most; off the corner ${cm(share(wide, 0.5))}, ${cm(Math.max(...wide))} at most (was ${cm(share(wasWide, 0.5))}, ${cm(Math.max(...wasWide))})`)
    assert.ok(Math.max(...rest) < 0.1, 'it comes to rest where they are')
    assert.ok(Math.max(...over) <= 1.5, 'past where they stopped')
  }
})

const BAD = LINES['150 ms, ±15 ms, 1% lost']
test('the walk goes by how fast they went', (t) => {
  const { is } = play(BAD, (ms) => [RUN * M * ms / 1000, 0, 0], 40, { seed: 3 }), on = is.filter((f) => f.t > 2000)
  const low = (k) => share(on.map((f) => f[k]), 0.05), paces = `${(low('pace') / M).toFixed(2)}–${(share(on.map((f) => f.pace), 0.95) / M).toFixed(2)} m/s, ${low('walking').toFixed(2)} of a walk`
  t.diagnostic(`a run of ${RUN} m/s at p05 to p95: ${paces}`)
  assert.ok(low('walking') > 0.9 && low('pace') > 0.9 * RUN * M && share(on.map((f) => f.pace), 0.95) < 1.1 * RUN * M, paces)
  assert.ok(low('running') > runningAt(0.9 * RUN * M) - 1e-9)
})

test('their feet cover the ground they are drawn over, at any rate of frames', () => {
  // (Frames that fall on the very time of a place are the ones to miss it, so these are told on the frame.)
  for (const every of [FRAME, 50, 1000 / 144]) for (const v of [WALK, RUN]) {
    const p = page(), speed = v * M
    let first = null, last = null
    for (let i = 0, told = 0; i * every < 8000; i++) {
      const t = i * every
      for (; told * 100 <= t + 1e-6; told++) p.hear({ by: 'ada', name: 'Ada', at: [told * speed / 10, 0, 0], yaw: 0, seat: false, t: START + told * 100 + WRONG, n: told + 1 }, START + t)
      const d = p.draw(START + t)
      if (t > 3000) { last = { x: d.at[0], stride: d.stride, pace: d.pace }; first ??= last }
    }
    const stepped = (last.stride - first.stride) * strideAt(speed), went = last.x - first.x
    assert.ok(went > 4.5 * speed && Math.abs(stepped / went - 1) < 0.03, `${Math.round(1000 / every)} a second at ${v} m/s: feet for ${stepped.toFixed(1)} of ${went.toFixed(1)} cells`)
    assert.ok(Math.abs(last.pace / speed - 1) < 0.02, `their pace is ${last.pace.toFixed(1)} of ${speed}`)
  }
})

test('one lost packet now and then is not waited for, and many are', (t) => {
  const line = LINES['60 ms, ±15 ms'], lag = (loss) => share(SEEDS.flatMap((seed) => steady(play({ ...line, loss }, (ms) => [WALK * M * ms / 1000, 0, 0], 60, { seed }).is, WALK).behind), 0.5)
  const [none, few, many] = [0, 0.01, 0.1].map(lag)
  t.diagnostic(`${Math.round(none)} ms behind with none lost, ${Math.round(few)} with 1%, ${Math.round(many)} with 10%`)
  assert.ok(few - none < 10 && many - none > 40)
})

test('someone put somewhere else is there in one frame', (t) => {
  for (const [name, line] of Object.entries(LINES)) for (let seed = 1; seed <= 20; seed++) {
    const there = [5000, 40, -9000], { is } = play(line, (ms) => (ms < 3000 ? [WALK * M * ms / 1000, 0, 0] : [there[0], there[1], there[2] + WALK * M * (ms - 3000) / 1000]), 6, { seed })
    const between = is.filter((f) => flat(f.at, there) > 60 && f.at[0] > 60)
    assert.equal(between.length, 0, `${name}: seen on the way in ${between.length} frames`)
    const first = is.find((f) => f.at[0] > 60)
    assert.ok(first.t < 3000 + 700, `${name}: only there after ${Math.round(first.t - 3000)} ms`)
    if (seed === 1) t.diagnostic(`${name}: there ${Math.round(first.t - 3000)} ms after`)
  }
})

test('someone in a car is drawn where the car is, and beside it when they get out', (t) => {
  // A car without times is drawn where the last word of it puts it (physics-bridge.ts; with them: timed-cars.mjs), told over the same line: at 20 m/s, turning.
  const speed = 200, turn = 0.3, r = speed / turn, out = 9000
  const car = (ms) => [r * Math.sin(turn * ms / 1000), 0, r * (1 - Math.cos(turn * ms / 1000))]
  const beside = car(out).map((v, k) => v + (k === 0 ? 15 : 0))
  // They walk to where the car is, and it is on the move from the first.
  const where = (ms) => (ms < 2000 ? [-WALK * M * (2000 - ms) / 1000, 0, 25] : ms < out ? car(ms) : beside)
  for (const [name, line] of Object.entries({ 'clean, 150 ms': LINES['clean, 150 ms'], '150 ms, ±15 ms': LINES['150 ms, ±15 ms'] })) {
    const both = play(line, where, 12, { riding: (ms) => (ms >= 2000 && ms < out ? 'car' : null), yaw: (ms) => (ms >= 2000 && ms < out ? Math.PI / 2 + turn * ms / 1000 : 0) })
    const off = (frames) => frames.filter((f) => f.t > 3000 && f.t < out - 100).map((f) => flat(f.at, car(f.t - line.trip / 2)))
    const was = off(both.was), is = off(both.is)
    t.diagnostic(`${name}: ${(share(is, 0.5) / M).toFixed(2)} m from their seat, ${(share(is, 0.95) / M).toFixed(2)} at p95 (was ${(share(was, 0.5) / M).toFixed(2)}, ${(share(was, 0.95) / M).toFixed(2)})`)
    assert.ok(share(is, 0.95) < 6, 'they trail behind the car')
    assert.ok(both.is.filter((f) => f.t > 3000 && f.t < out).every((f) => f.walking < 0.1), 'they do not walk in it')
    const after = both.is.filter((f) => f.t > out + 300)
    assert.ok(after.every((f) => flat(f.at, beside) < 0.1), 'they stand beside it, and do not slide there')
  }
})

test('what is late, told twice, or out of a server from before this', () => {
  const at = (x) => [x, 0, 0], who = (x, t, n, more) => ({ by: 'ada', name: 'Ada', at: at(x), yaw: 0, seat: false, t: START + t, n, ...more })
  const v = page()
  for (let i = 0; i < 20; i++) { v.hear(who(i, i * 100, i + 1), START + i * 100 + 30); v.draw(START + i * 100 + 31) }
  const before = [...v.draw(START + 1935).at]
  // An older place, and the newest again with something new to say of them.
  v.hear(who(-500, 1000, 5), START + 1936); v.hear(who(19, 1900, 20, { down: true }), START + 1936)
  assert.ok(Math.abs(v.draw(START + 1936).at[0] - before[0]) < 0.1, 'an older place moved them')
  assert.ok(v.draw(START + 2000).down > 0, 'what else was said is heard')
  // The object is the same each frame: nothing is made for each person each frame.
  assert.equal(v.draw(START + 2010), v.draw(START + 2020))
  const old = page(), xs = []
  for (let t = 0; t < 6000; t += 10) { if (t % 100 === 0) old.hear({ by: 'ada', name: 'Ada', at: at(t * 0.014), yaw: 0, seat: false }, START + t); if (t > 1500) xs.push(old.draw(START + t).at[0]); else old.draw(START + t) }
  assert.ok(xs.every((x, i) => !i || Math.abs(x - xs[i - 1] - 0.14) < 0.02), 'a server that says no time')
})

test('a clock that is out by as long as the history took moves nobody', () => {
  // (A world with no door has the stamp on its history for a clock, link.ts: here it is 1.8 s slow.)
  const v = page(), xs = []
  for (let t = 0; t < 8000; t += 10) { const now = START + t - 1800; if (t % 100 === 0) v.hear({ by: 'ada', name: 'Ada', at: [t * 0.045, 0, 0], yaw: 0, seat: false, t: START + t - 20, n: t }, now); const d = v.draw(now); if (t > 1500) xs.push(t * 0.045 - d.at[0]) }
  assert.ok(Math.max(...xs) < 0.045 * 350 && Math.min(...xs) > 0, `${Math.max(...xs) / 0.045} ms behind`)
})

test('whoever the world moves starts from where they stood, and is told once more as they stop', () => {
  const v = page(), ada = (x, t, n) => ({ by: 'r/ada', name: 'Ada', at: [x, 0, 0], yaw: 0, seat: true, t: START + t, n })
  const told = [[0, 0, 1], [0, 1000, 2], [1.3, 1900, 3], [2.6, 2000, 4], [3.9, 2100, 5], [3.9, 2200, 6]], xs = []
  for (let t = 0; t < 3000; t += 10) { for (const [x, at, n] of told) if (at + 30 === t) v.hear(ada(x, at, n), START + t); const d = v.draw(START + t); if (d) xs.push(d.at[0]) }
  assert.ok(xs.every((x, i) => !i || (x - xs[i - 1] >= -1e-9 && x - xs[i - 1] < 0.16)), 'they jump')
  assert.ok(Math.max(...xs) < 3.95 && Math.abs(xs.at(-1) - 3.9) < 0.01)
})

test('the world marks whom it carries as it steps, and no sooner', () => {
  const p = { by: 'ada', at: [80, 0, 100], yaw: 0, name: 'Ada' }, folk = new Map([['ada', p]])
  const a = { pose: { at: [100, 5, 100], rot: [0, 0, 0, 1] }, controls: { motor: {}, scheme: 'drive' } }, alive = new Map([['car', a]])
  let step = START
  const driven = livingThings({ alive, folk, tell() {}, happen() {}, changed() {}, drive() {}, stand: () => 0, sampled: (p, thing) => mark(p, step, thing) })
  assert.equal(driven.rides('ada', 'car', true, START), '')
  driven.carry(START)
  const first = { ...p.sampled }
  assert.deepEqual([first.t, first.riding], [START, 'car'])
  driven.carry(START + 50)
  assert.equal(p.sampled.n, first.n, 'the same step is the same place')
  step += 100; a.pose.at[0] += 20
  driven.carry(START + 130)
  assert.deepEqual([p.sampled.t, p.sampled.n], [START + 100, first.n + 1])
  // A page that lies about when, or whose clock jumps, moves the time by half a second at most, and never past now.
  const q = { by: 'eve', at: [0, 0, 0], yaw: 0 }
  let last = -Infinity
  for (const [i, seq] of [0, 100, 9e15, 300, -9e15, 500, NaN, 700].entries()) {
    q.at = [i, 0, 0]
    const now = START + i * 100, { t } = markHeard(q, now, seq)
    assert.ok(t > last && t <= now + 1 && t >= now - 500, `${t - now}`)
    last = t
  }
})

const ada = (x, t, n, more) => ({ by: 'ada', name: 'Ada', at: Array.isArray(x) ? x : [x, 0, 0], yaw: 0, seat: false, t: START + t, n, ...more })
/** Tells a track and draws it at 100 Hz until `end`: every frame's place. `told`: [heard at, who]. */
const watch = (told, end, track = personTrack()) => {
  const out = []
  for (let t = 0, i = 0; t <= end; t += 10) { while (i < told.length && told[i][0] <= t) { track.hear(told[i][1], START + told[i][0]); i++ } track.draw(START + t, 0.01); out.push({ t, at: [...track.at], yaw: track.yaw, behind: track.behind, speed: track.speed }) }
  return out
}

test('places told a moment apart throw nobody across the city', () => {
  // Two that waited in one queue are a ms apart; so are two from a page whose numbers go up by one, however far apart they were made.
  for (const told of [[[0, ada(0, 0, 1)], [0, ada(4.5, 1, 2)]], [[0, ada(0, 0, 1)], [100, ada(4.5, 1, 2)]], [[0, ada(0, 0, 1)], [100, ada(4.5, 100, 2)], [200, ada(9, 101, 3)], [300, ada(13.5, 102, 4)]]]) {
    const most = Math.max(...told.map(([, w]) => w.at[0])), xs = watch(told, 1500).map((f) => f.at[0])
    assert.ok(Math.max(...xs) <= most + 4, `drawn ${(Math.max(...xs) / M).toFixed(1)} m along, and told ${(most / M).toFixed(2)}`)
  }
  // And as the world marks them: the page's numbers go up by one.
  const p = { by: 'ada', at: [0, 0, 0], yaw: 0 }, told = []
  for (let i = 0; i < 30; i++) { p.at = [i * 4.5, 0, 0]; const m = markHeard(p, START + i * 100, 5000 + i); told.push([i * 100 + 30, ada(p.at, m.t - START, m.n)]) }
  const off = watch(told, 3500).map((f) => f.at[0] - Math.min(29, Math.ceil(f.t / 100)) * 4.5)
  assert.ok(Math.max(...off) <= 1.5, `${(Math.max(...off) / M).toFixed(1)} m ahead of them`)
})

test('no number that can come over the line leaves someone nowhere for good', () => {
  const tiny = watch([[0, ada(0, 0, 1)], [100, ada(Number.MIN_VALUE, 100, 2)], [700, ada(1, 700, 3)], [800, ada(2, 800, 4)], [900, ada(2, 900, 5)]], 1500)
  assert.ok(tiny.every((f) => [...f.at, f.yaw].every(Number.isFinite)) && Math.abs(tiny.at(-1).at[0] - 2) < 0.01, 'a step of nothing')
  const odd = [0, Number.MIN_VALUE, -Number.MIN_VALUE, 1e-300, 1e300, -Number.MAX_VALUE, Number.MAX_VALUE, 2 ** 30, -(2 ** 30), 1e-9, NaN, Infinity, 3], next = random(5), pick = () => odd[Math.floor(next() * odd.length)]
  for (let k = 0; k < 300; k++) {
    const track = personTrack(), told = []
    for (let i = 0; i < 12; i++) told.push([i * 50, ada([pick(), pick(), pick()], next() < 0.2 ? pick() : i * 50, i + 1, { yaw: pick(), ...(next() < 0.3 ? { riding: 'car' } : {}) })])
    // Then some good ones.
    for (let i = 0; i < 20; i++) told.push([1000 + i * 100, ada([Math.min(i, 18), 5, -Math.min(i, 18)], 1000 + i * 100, 100 + i, { yaw: 1 })])
    const seen = watch(told, 4500, track), last = seen.at(-1)
    assert.ok(seen.every((f) => [...f.at, f.yaw, f.speed].every(Number.isFinite)), `run ${k}: not a number`)
    assert.ok(Math.hypot(last.at[0] - 18, last.at[1] - 5, last.at[2] + 18) < 0.1 && Math.abs(Math.sin((last.yaw - 1) / 2)) < 0.01, `run ${k}: ${last.at} ${last.yaw}`)
  }
})

/** The world's carrying of whoever rides (rules/things.mjs), a step of 100 ms at a time, and what it tells of them. */
function carried(p, pose) {
  const folk = new Map([[p.by, p]]), told = [], a = { pose, controls: { motor: {}, scheme: 'drive' } }
  let now = 0
  const tell = (p) => { const m = placed(p, START + now, START + now); told.push([now + 30, { by: p.by, name: 'Ada', at: [...p.at], yaw: p.yaw, seat: p.seat, move: p.move && { ...p.move }, t: m.t, n: m.n, ...(m.riding ? { riding: m.riding } : {}) }]) }
  const driven = livingThings({ alive: new Map([['car', a]]), folk, tell, happen() {}, changed() {}, drive() {}, stand: () => 0, sampled: (p, thing) => mark(p, START + now, thing) })
  return { driven, told, a, tell, step: (t) => { now = t; driven.carry(START + t) } }
}
test('whoever rides stops with what carries them, a page\'s person or a seat, and is told as out when they get out', () => {
  for (const seat of [true, false]) {
    const p = { by: 'ada', name: 'Ada', at: [0, 0, 0], yaw: 0, seat }, w = carried(p, { at: [0, 3, 0], rot: [0, 0, 0, 1] })
    assert.equal(w.driven.rides('ada', 'car', true, START), '')
    // 20 m/s, and stopped dead at cell 100.
    for (let t = 0; t <= 2500; t += 100) { w.a.pose.at = [Math.min(100, t / 5), 3, 0]; w.step(t) }
    const at = watch(w.told, 2500).at(-1).at[0]
    assert.ok(Math.abs(at - 100) < 0.5, `${seat ? 'a seat' : 'a page'}: ${((at - 100) / M).toFixed(1)} m from the car two seconds after it stopped`)
    assert.ok(w.told.length < 12, 'and a car that stands is not told of for ever')
    w.driven.rides('ada', 'car', false, START)
    assert.equal(w.told.at(-1)[1].riding, undefined, 'still told as riding')
  }
  // Out of the car, their feet are beside it: there at once, not a slide.
  const seen = watch([[0, ada(0, 0, 1, { riding: 'car' })], [100, ada(0, 100, 2, { riding: 'car' })], [200, ada(0, 200, 3)], [300, ada(18, 300, 4)], [400, ada(18, 400, 5)]], 800)
  assert.ok(seen.every((f) => f.at[0] < 0.01 || Math.abs(f.at[0] - 18) < 0.01), 'they slide out of it')
})

test('whoever falls lands on the floor, however late that is heard', () => {
  const told = [[0, ada([0, 30, 0], 0, 1)], [100, ada([0, 20, 0], 100, 2)], [200, ada([0, 10, 0], 200, 3)], [300, ada([0, 0, 0], 300, 4)]]
  for (let t = 400; t < 1500; t += 100) told.push([Math.max(t, 810), ada([0, 0, 0], t, t / 100 + 1)])
  const low = Math.min(...watch(told, 2000).map((f) => f.at[1]))
  assert.ok(low >= -1e-9, `${(-low * 10).toFixed(0)} cm under it`)
  // Someone fast who is not carried goes on by little too: nobody knows where they stop.
  const fast = [[0, ada(0, 0, 1)], [100, ada(20, 100, 2)], [200, ada(40, 200, 3)], [300, ada(60, 300, 4)]]
  const far = Math.max(...watch(fast, 1500).map((f) => f.at[0]))
  assert.ok(far <= 70, `${((far - 60) / M).toFixed(1)} m on from the last word of them`)
})

test('a clock that is set, and a queue of old places, are forgotten at once', (t) => {
  for (const by of [-700, 700, -5000]) {
    const p = { by: 'ada', at: [0, 0, 0], yaw: 0 }
    for (let i = 0; i < 80; i++) {
      const real = i * 100, now = START + real + 5 + (i >= 40 ? by : 0)
      p.at = [i, 0, 0]
      const m = markHeard(p, now, 9000 + real, real + 5)
      assert.ok(m.t <= now, `the clock set by ${by}: a place ${m.t - now} ms from now`)
      assert.ok(i < 41 || now - m.t <= 1, `the clock set by ${by}: told as ${now - m.t} ms ago`)
    }
  }
  // The world's clock goes back by 700 ms, and the page's follows 2 s later.
  const track = personTrack(), xs = []
  let n = 0
  for (let ms = 0; ms < 12_000; ms += 10) {
    const set = ms >= 5000 ? -700 : 0, clock = START + ms + (ms >= 7000 ? -700 : 0)
    if (ms % 100 === 0) track.hear(ada(ms * 0.045, ms - 30 + set, ++n), clock)
    track.draw(clock, 0.01); xs.push(ms * 0.045 - track.at[0])
  }
  assert.ok(Math.max(...xs.slice(200)) < 0.045 * 500 && Math.min(...xs.slice(200)) > -1.5, `${Math.max(...xs.slice(200)) / 0.045} ms behind`)
  // A page that was held for a minute hears all of it at once.
  const held = []
  for (let i = 0; i < 1000; i++) held.push([i < 100 ? i * 100 + 30 : Math.max(i * 100 + 30, 70_000), ada(i * 1.4, i * 100, i + 1)])
  const seen = watch(held, 80_000), over = seen.filter((f) => f.t > 72_000).map((f) => f.behind), rest = seen.filter((f) => f.t > 5000 && f.t < 9000).map((f) => f.behind)
  t.diagnostic(`${Math.round(Math.max(...rest))} ms behind before, ${Math.round(Math.max(...over))} at most from two seconds after`)
  assert.ok(Math.max(...over) <= Math.max(...rest) + 5, 'one queue holds the delay up')
})

test('in a car of a server from before this, they are in it', (t) => {
  // It says neither when nor who rides, and says the last place again each time their own page speaks.
  const v = page(), was = eased(), off = [], wasOff = [], move = { n: 1, name: 'drive', since: START }
  let x = 0
  for (let ms = 0; ms < 8000; ms += 10) {
    if (ms % 100 === 0) x = ms / 5
    if (ms % 100 === 0 || ms % 100 === 40) { const who = { by: 'ada', name: 'Ada', at: [x, 0, 0], yaw: 0, seat: false, move }; v.hear(who, START + ms + 75); was.hear(who) }
    const d = v.draw(START + ms + 75), w = was.draw(0, 0.01)
    if (ms > 2000) { off.push(Math.abs(d.at[0] - ms / 5)); wasOff.push(Math.abs(w.at[0] - ms / 5)) }
  }
  t.diagnostic(`${(share(off, 0.5) / M).toFixed(2)} m from the car, ${(share(off, 0.95) / M).toFixed(2)} at p95 (was ${(share(wasOff, 0.5) / M).toFixed(2)}, ${(share(wasOff, 0.95) / M).toFixed(2)})`)
  assert.ok(share(off, 0.95) < 5)
})

test('what is shown of someone is where they are drawn', () => {
  const v = page()
  for (let i = 0; i < 20; i++) { v.hear(ada(i, i * 100, i + 1), START + i * 100); v.draw(START + i * 100) }
  const { at } = v.draw(START + 1901)
  assert.deepEqual([...v.where('ada')], [...at], 'where() is not the drawn place')
  // Who may be spoken to and where a voice comes from (they need the whole page to run): both ask that, and not what was last told.
  const source = (name) => readFileSync(new URL(`../../games/voxels-world/places/sf/main/${name}`, import.meta.url), 'utf8')
  assert.match(source('person-shadow.ts'), /remoteActors\.set\(who\.by, \{[^\n]*at: others\?\.where\(who\.by\)/)
  assert.match(source('tools-api.ts'), /spoke\(\{ \.\.\.v, at: others\?\.where\(v\.by\)/)
})

test('a real server: two pages hear when each was where, by its clock, and in order', async () => {
  // What holds on a machine of any speed: how late anything comes is not known here, only that nothing is told as
  // before it was sent or after it was heard. (All of this is one machine, so there is one clock.)
  const { serve } = await import('./kit.mjs'), { link } = await import('../page/link.ts')
  const server = await serve('/dev/null', ['--world', join(mkdtempSync(join(tmpdir(), 'timed-people-')), 'world.log')]), wait = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    // (Node keeps a session store of its own: two pages are two sessions.)
    const one = () => { try { sessionStorage.clear() } catch { /* a Node without one */ } return link(`${server.url}/world`) }
    const pages = [one(), one()], heard = [[], []], from = (k, x) => x - 600 - 20 * k
    let wrong
    pages.forEach((l, i) => { l.onhere = (who) => heard[i].push({ ...who, got: Date.now() }); l.onerror = (e) => { wrong ??= e.message } })
    const until = async (what, ok) => { for (const end = Date.now() + 60_000; !ok(); await wait(50)) assert.ok(!wrong && Date.now() < end, wrong ?? `never: ${what}`) }
    await until('live', () => pages.every((l) => l.live))
    // An actor of a rule beside them: whom the world moves is marked as well.
    const rule = `on('start', (world) => { world.actor('ann', { name: 'Ann', at: [708, 4010], to: [708, 3950] }) })`
    assert.equal(await pages[0].ask({ rule: { id: 'walks', name: 'Ann walks', source: rule } }), true)
    const begun = Date.now(), of = (i, by) => heard[i].filter((w) => w.by === by), ann = (i) => of(i, 'walks/ann').filter((w, k, all) => !k || w.n !== all[k - 1].n)
    const say = setInterval(() => { const at = 14 * (Date.now() - begun) / 1000; pages.forEach((l, k) => l.here([600 + 20 * k + at, 300, 4000], 0, k ? 'Bo' : 'Ada')) }, 100)
    try { await until('heard', () => [0, 1].every((i) => of(i, pages[1 - i].me).length >= 25 && ann(i).length >= 20)) } finally { clearInterval(say) }
    heard.forEach((_, i) => {
      const k = 1 - i, other = of(i, pages[k].me), up = (all) => all.every((w, j) => !j || (w.n > all[j - 1].n && w.t > all[j - 1].t))
      assert.ok(up(other), 'the numbers and the times go up')
      const sent = (w) => begun + from(k, w.at[0]) / 14 * 1000
      for (const w of other) assert.ok(w.t >= sent(w) - 3 && w.t <= w.got + 3, `sent at 0, told as at ${Math.round(w.t - sent(w))} ms, heard at ${Math.round(w.got - sent(w))}`)
      // Drawn from what came, they are never further on than they had got.
      const track = personTrack()
      for (let t = other[0].got, j = 0; t < other.at(-1).got; t += 10) {
        for (; j < other.length && other[j].got <= t; j++) track.hear(other[j], t)
        track.draw(t, 0.01)
        const on = from(k, track.at[0]), most = 14 * (t - begun) / 1000
        assert.ok(on > -0.1 && on <= most + 1.6, `drawn at ${on.toFixed(1)} cells, and they had got to ${most.toFixed(1)}`)
      }
      const her = ann(i)
      assert.ok(up(her), 'Ann too')
      const paces = her.slice(1).map((w, j) => flat(w.at, her[j].at) / (w.t - her[j].t) * 1000).filter((v, j) => her[j + 1].t - her[j].t >= 50)
      assert.ok(paces.some((v) => v > 5) && share(paces, 0.9) < 16, `the world moves her at 13 cells a second, and by the times told at up to ${share(paces, 0.9).toFixed(1)}`)
    })
  } finally { server.stop() }
  setTimeout(() => process.exit(), 200).unref()
})
