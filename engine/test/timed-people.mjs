// Someone else's walk is drawn at the pace they walk it (#2387). Where people are goes round about ten times a second,
// and a real line brings the tellings unevenly: some late, and after a lost packet several at once. The page went to
// each as it came, so a steady walk was seen to pulse, stop and sprint. Here one person's page tells a world where they
// are over one line, the world marks each place with its own time (rules/sampled.mjs) and tells it on over another, and
// presence.ts draws them at 60 Hz. The lines are played by hand from seeds: no network, no clock, the same every run.
// The old rule (go to the last place told, at 12 a second) is run over the very same lines beside it, and must fail.
//
//   node --test test/timed-people.mjs
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { mark, markHeard } from '../rules/sampled.mjs'
import { things as livingThings } from '../rules/things.mjs'

globalThis.location ??= { search: '?name=viewer', hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/' }
const { presence } = await import('../page/presence.ts')
const { runningAt } = await import('../page/people.ts')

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
  presence(far, folk, { line: {}, heard() {} }, () => ({ at: [0, 0, 0], yaw: 0 }), new Set())
  globalThis.setInterval = every
  const as = (now, f) => { clock = now + WRONG; performance.now = () => now - START + 1000; try { return f() } finally { performance.now = mono } }
  return { hear: (who, now) => as(now, () => far.onhere(who)), draw: (now) => as(now, () => folk.from[0](null, 0)[0]) }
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
    const out = []
    let i = 0
    for (let t = 0; t < s * 1000; t += FRAME) {
      while (i < due.length && due[i].at <= t) { who.hear(due[i].who, START + due[i].at); i++ }
      const d = who.draw(START + t, FRAME / 1000)
      if (d) out.push({ t, at: [...d.at], yaw: d.yaw, pace: d.pace, walking: d.walking, stride: d.stride, running: d.running })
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
  const on = frames.filter((f) => f.t > 1500), speeds = [], behind = []
  let back = 0
  for (let i = 1; i < on.length; i++) {
    const step = on[i].at[0] - on[i - 1].at[0]
    speeds.push(step / (v * M * FRAME / 1000)); if (step < -1e-6) back++
    behind.push(on[i].t - on[i].at[0] / (v * M) * 1000)
  }
  return { speeds, back, behind }
}
for (const [name, line] of Object.entries(LINES)) for (const v of [WALK, RUN]) test(`${v} m/s in a straight line: ${name}`, (t) => {
  const all = { was: { speeds: [], behind: [], back: 0 }, is: { speeds: [], behind: [], back: 0 } }
  for (const seed of SEEDS) {
    const both = play(line, (ms) => [v * M * ms / 1000, 0, 0], 60, { seed })
    for (const k of ['was', 'is']) { const o = steady(both[k], v); all[k].speeds.push(...o.speeds); all[k].behind.push(...o.behind); all[k].back += o.back }
  }
  const said = ({ speeds, behind, back }) => `${share(speeds, 0.05).toFixed(2)}–${share(speeds, 0.95).toFixed(2)} of the true speed (1st to 99th ${share(speeds, 0.01).toFixed(2)}–${share(speeds, 0.99).toFixed(2)}), ${Math.round(share(behind, 0.5))} ms behind, ${Math.round(share(behind, 0.95))} at p95, ${back} frames back`
  t.diagnostic(`was ${said(all.was)}`)
  t.diagnostic(`is  ${said(all.is)}`)
  const within = ({ speeds }) => share(speeds, 0.05) >= 0.85 && share(speeds, 0.95) <= 1.15
  assert.ok(within(all.is), 'the pace is not theirs')
  assert.equal(all.is.back, 0, 'it goes back')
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
test('the walk goes by how fast they went, and their feet stay with it', (t) => {
  const { is } = play(BAD, (ms) => [RUN * M * ms / 1000, 0, 0], 40, { seed: 3 }), on = is.filter((f) => f.t > 2000)
  const low = (k) => share(on.map((f) => f[k]), 0.05), paces = `${(low('pace') / M).toFixed(2)}–${(share(on.map((f) => f.pace), 0.95) / M).toFixed(2)} m/s, ${low('walking').toFixed(2)} of a walk`
  t.diagnostic(`a run of ${RUN} m/s at p05 to p95: ${paces}`)
  assert.ok(low('walking') > 0.9 && low('pace') > 0.9 * RUN * M && share(on.map((f) => f.pace), 0.95) < 1.1 * RUN * M, paces)
  assert.ok(low('running') > runningAt(0.9 * RUN * M) - 1e-9)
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
  // The car is drawn where the last word of it puts it (physics-bridge.ts), told over the same line: at 20 m/s, turning.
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
  const p = { by: 'ada', at: [0, 0, 0], yaw: 0, name: 'Ada' }, folk = new Map([['ada', p]])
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

test('a real server: two pages hear when each was where, by its clock, and in order', async () => {
  const { serve } = await import('./kit.mjs'), { link } = await import('../page/link.ts')
  const server = await serve('/dev/null', ['--world', join(mkdtempSync(join(tmpdir(), 'timed-people-')), 'world.log')]), wait = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    // (Node keeps a session store of its own: two pages are two sessions.)
    const one = () => { try { sessionStorage.clear() } catch { /* a Node without one */ } return link(`${server.url}/world`) }
    const pages = [one(), one()], heard = [[], []]
    let wrong
    pages.forEach((l, i) => { l.onhere = (who) => heard[i].push({ ...who, got: Date.now() }); l.onerror = (e) => { wrong ??= e.message } })
    for (const end = Date.now() + 30_000; !pages.every((l) => l.live); await wait(50)) assert.ok(!wrong && Date.now() < end, wrong ?? 'never live')
    // An actor of a rule beside them: whom the world moves is marked as well.
    const rule = `on('start', (world) => { world.actor('ann', { name: 'Ann', at: [708, 4010], to: [708, 3950] }) })`
    assert.equal(await pages[0].ask({ rule: { id: 'walks', name: 'Ann walks', source: rule } }), true)
    const begun = performance.now()
    for (let i = 0; i < 30; i++) {
      const ms = performance.now() - begun
      pages.forEach((l, k) => l.here([600 + 20 * k + 14 * ms / 1000, 300, 4000], 0, k ? 'Bo' : 'Ada'))
      await wait(100)
    }
    const steps = () => new Set(heard[0].filter((w) => w.by === 'walks/ann').map((w) => w.n)).size
    for (const end = Date.now() + 10_000; steps() < 20 && Date.now() < end;) await wait(100)
    await wait(300)
    assert.equal(wrong, undefined)
    heard.forEach((all, i) => {
      const other = all.filter((w) => w.by === pages[1 - i].me)
      assert.ok(other.length >= 25, `${other.length} heard`)
      assert.ok(other.every((w, k) => !k || (w.n > other[k - 1].n && w.t > other[k - 1].t)), 'the numbers and the times go up')
      assert.ok(other.every((w) => w.t <= w.got + 2 && w.got - w.t < 2000), 'the time is the server\'s')
      // (The first few of a server just started are heard late, and how late is known once a quick one has come.)
      const paces = other.slice(6).map((w, k) => (w.at[0] - other[k + 5].at[0]) / (w.t - other[k + 5].t) * 1000)
      assert.ok(share(paces, 0.2) > 12.6 && share(paces, 0.8) < 15.4, `they walked at 14 cells a second, and by the times told at ${share(paces, 0.2).toFixed(1)}–${share(paces, 0.8).toFixed(1)}`)
      // (Told of something else, she is told in the same place under the same number.)
      const told = all.filter((w) => w.by === 'walks/ann'), ann = told.filter((w, k) => !k || w.n !== told[k - 1].n)
      assert.ok(ann.length > 10 && ann.every((w, k) => !k || (w.n > ann[k - 1].n && w.t > ann[k - 1].t)), `Ann: ${ann.length}`)
      const went = ann.slice(2).map((w, k) => flat(w.at, ann[k + 1].at) / (w.t - ann[k + 1].t) * 1000).filter((v) => v > 0)
      assert.ok(share(went, 0.1) > 11 && share(went, 0.9) < 15, `the world moves her at 13 cells a second, and by the times told at ${share(went, 0.1).toFixed(1)}–${share(went, 0.9).toFixed(1)}`)
    })
  } finally { server.stop() }
  setTimeout(() => process.exit(), 200).unref()
})
