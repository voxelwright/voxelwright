// A page behind a door keeps the server's time (#2387): the clock everyone's moves and the street go by. It was set once,
// by the stamp on "now", which the server writes before the whole history goes down the line: whoever joined a lived-in
// world was over a second slow for as long as they stayed, and fourteen on a line that loses packets. The page's own
// door (door.ts `admitted`), line (link.ts) and clock (door-clock.ts), with a host and a line played by hand: the
// host's pongs wait behind the history like everything else that comes down.
//
//   node --test test/door-clock.mjs
import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { doorClock } from '../page/door-clock.ts'
import { admitted } from '../page/door.ts'
import { ECHO, GROUND, NOW } from '../page/frames.ts'
import { link } from '../page/link.ts'

const frame = (kind, n, body) => Buffer.concat([Buffer.from(Uint32Array.of(kind, n, body.length).buffer), body])
const json = (v) => Buffer.from(JSON.stringify(v))
const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)) }
/** Numbers from 0 to 1, the same ones every run. */
const random = (seed) => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const wallNow = Date.now, monoNow = performance.now
/** The server's clock is this far ahead of the page's own, ms. */
const APART = 137_000, START = 1_800_000_000_000
let open = null
afterEach(() => { open?.lost('the check is over'); open = null; mock.timers.reset(); Date.now = wallNow; performance.now = monoNow })

/**
 * A page joined to a host over a line. `history`: its KB; `speed`: KB a second; `each`: ms each way; `up` and `down`:
 * noise on top, ms, by a seeded number; `says`: whether the host says its time in a pong (one of an older build does
 * not); `deaf`: pings it never gets, so the first answers wait behind the history.
 */
async function joined({ history = 1440, speed = 1250, each = 75, up = () => 0, down = () => 0, says = true, deaf = 0 } = {}) {
  let real = 0, wall = START, mono = 5000, free = 0, seq = 0
  const due = [], server = () => START + real + APART, next = random(7)
  Date.now = () => wall; performance.now = () => mono
  mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const later = (at, f) => due.push({ at, seq: seq++, f })
  class Channel extends EventTarget { readyState = 'open'; send(m) { later(real + each + up(next()), () => host(this, m)) } }
  const ch = { ctl: new Channel(), down: new Channel(), up: new Channel() }
  /** Down the line, one thing after another at its speed. */
  const tell = (c, data, bytes) => { free = Math.max(free, real) + bytes / 1024 / speed * 1000; later(free + each + down(next()), () => c.dispatchEvent(Object.assign(new Event('message'), { data }))) }
  const stream = (b) => tell(ch.down, new Uint8Array(Buffer.concat([Buffer.alloc(4), b])).buffer, b.length)
  function host(c, m) {
    m = JSON.parse(m)
    if (m.ping !== undefined) { if (deaf-- > 0) return; return tell(ch.ctl, JSON.stringify({ pong: m.ping, ...(says ? { at: Math.round(server()) } : {}) }), 60) }
    if (c !== ch.up) return
    // (The page may also ask for `packed=1`, as it does where it can unpack. A host need not pack: every frame says what it is.)
    const asked = new URL(m.p, 'http://host')
    if (!asked.pathname.endsWith('/stream') || asked.searchParams.get('from') !== '0') return
    const stamp = frame(NOW, Math.ceil(history / 16), Buffer.from(Float64Array.of(server()).buffer))
    tell(ch.up, JSON.stringify({ n: m.n, s: 200, stream: true }), 60)
    stream(frame(GROUND, 0, json({ release: null })))
    for (let n = 0; n < Math.ceil(history / 16); n++) stream(frame(ECHO, n, json({ by: 'ada', gone: 'x'.repeat(16_300) })))
    stream(stamp)
  }
  const pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 256 << 10 }, connectionState: 'connected', close() {} })
  const door = open = admitted(pc, ch, { you: 'ada', name: 'Ada' }, null), l = link('/world', door)
  const p = {
    l, why: null, error: () => l.clock() * 1000 - server(),
    set: (by) => { wall += by },
    /** Goes on for `s` seconds, 5 ms at a time, and answers how far off the clock was at its worst while live, and how often it went back. */
    async run(s, until = () => false) {
      let worst = 0, back = 0, was = -Infinity
      for (const end = real + s * 1000; real < end && !until();) {
        real += 5; wall += 5; mono += 5
        mock.timers.tick(5)
        const now = due.filter((d) => d.at <= real).sort((a, b) => a.at - b.at || a.seq - b.seq)
        for (const d of now) { due.splice(due.indexOf(d), 1); d.f() }
        if (now.length) await settle()
        if (l.live) { worst = Math.max(worst, Math.abs(p.error())); const c = l.clock(); if (c < was) back++; was = c }
      }
      return { worst, back }
    },
    /** The machine sleeps: the page's monotonic clock stands, the wall's and the server's go on, and so does what is on the line. */
    sleep(s) { real += s * 1000; wall += s * 1000 },
  }
  door.ongone = (why) => { p.why = why }
  await settle()
  await p.run(120, () => l.live)
  assert.equal(l.live, true, 'the join goes live')
  return p
}
const ms = (v) => `${Math.round(v)} ms`

const lines = {
  'a clean line, 1.4 MB at 10 Mbit/s': [{}, 1000, 15],
  'a line that loses packets, 14 s of history and pongs up to 80 ms late': [{ speed: 103, up: (r) => 8 * r, down: (r) => 80 * r * r }, 13_000, 45],
}
for (const [name, [o, slow, bound]] of Object.entries(lines)) test(`a late joiner's clock on ${name}`, async (t) => {
  const old = await joined({ ...o, says: false }), before = old.error()
  await old.run(30)
  assert.ok(before < -slow && Math.abs(old.error() - before) < 10, `a server that does not say the time leaves it as it was: ${ms(before)}`)
  open.lost('the next'); mock.timers.reset()
  const page = await joined(o), first = page.error(), { worst, back } = await page.run(60)
  t.diagnostic(`by the stamp ${ms(before)} for good; by the pongs ${ms(first)} when live, ${ms(worst)} at worst in the next minute`)
  assert.ok(Math.abs(first) <= bound && worst <= bound, `${ms(first)} when live, ${ms(worst)} at worst`)
  assert.equal(back, 0, 'it never goes back')
})

test('pongs that wait behind the history put it right within twelve seconds of the last of it', async (t) => {
  // The first ping is lost, so every answer until the history ends is late one way by up to all of it.
  const page = await joined({ deaf: 1, speed: 350 }), first = page.error()
  await page.run(12)
  const { worst, back } = await page.run(60)
  t.diagnostic(`${ms(first)} when live, ${ms(worst)} at worst from twelve seconds on`)
  assert.ok(worst <= 15, `${ms(worst)} twelve seconds later`)
  assert.equal(back, 0)
})

test('setting the machine\'s own clock moves nothing, and is not silence', async (t) => {
  const page = await joined()
  for (const by of [3_600_000, -7_200_000]) {
    page.set(by)
    const { worst, back } = await page.run(20)
    t.diagnostic(`the wall clock set by ${by / 1000} s: ${ms(worst)} at worst`)
    assert.ok(worst <= 15, ms(worst)); assert.equal(back, 0)
  }
  assert.equal(page.why, null, 'the door stays open')
})

test('a machine asleep for a minute has the time again with its next pong', async (t) => {
  const page = await joined()
  await page.run(20)
  page.sleep(60)
  assert.ok(page.error() < -59_000, 'its clock stood')
  // One pong may be on the line from before the sleep: the one after it is the first that knows.
  await page.run(4.5)
  const { worst } = await page.run(60)
  t.diagnostic(`${ms(worst)} at worst from 4.5 s after waking`)
  assert.ok(worst <= 15, ms(worst))
})

test('a page held for a minute keeps the time it had, whatever was waiting for it', () => {
  let mono = 1000
  const c = doorClock(() => mono)
  assert.equal(c.now(), null, 'not known until it is said')
  for (let i = 0; i < 5; i++) { c.heard(mono, mono + 500 + 40, mono + 80); mono += 2000 }
  // Sent before, heard a minute after: right to within half a minute, which is to say nothing.
  c.heard(mono, mono + 500 + 40, mono + 60_000); mono += 60_000
  assert.equal(Math.round(c.now() - mono), 500)
})

test('a small correction is brought in, a big one is set, and nonsense is neither', () => {
  let mono = 0
  const c = doorClock(() => mono), off = () => Math.round(c.now() - mono)
  c.heard(0, 700, 1000); mono = 1000 // 1 s round trip: 200 by its middle, and up to 500 off
  assert.equal(off(), 200)
  c.heard(1000, 1050 + 500, 1100); mono = 1100
  assert.ok(off() >= 200 && off() <= 211, `not at once: ${off()}`)
  mono += 2000; assert.equal(off() > 390 && off() < 420, true, `100 ms a second: ${off()}`)
  mono += 6000; assert.equal(off(), 500, 'and no further')
  for (const [sent, server, got] of [[mono, NaN, mono + 10], [mono, -Infinity, mono + 10], [-Infinity, mono, mono], [mono, mono, Infinity], [mono + 50, mono, mono], [NaN, mono, mono]]) c.heard(sent, server, got)
  assert.equal(off(), 500, 'what cannot be is not heard')
  c.heard(mono, mono + 5 + 9000, mono + 10); mono += 10
  assert.equal(off(), 9000, 'a server whose own clock was set is followed at once')
})

test('ten milliseconds are brought in after a gap in the answers too, and the clock does not step back', () => {
  let mono = 1000
  const c = doorClock(() => mono)
  c.heard(960, 960 + 40 + 500, 1040); mono = 1040
  mono += 6900
  const before = c.now()
  c.heard(mono - 40, mono - 20 + 490, mono) // quicker, so it is the one gone by, and 10 ms behind
  let was = before
  for (const end = mono + 200; mono < end; mono++) { const now = c.now(); assert.ok(now >= was, `back by ${was - now} ms`); was = now }
  assert.equal(Math.round(c.now() - mono), 490)
})

test('a host cannot put the clock where adding one to it does nothing', async () => {
  class Channel extends EventTarget { readyState = 'open'; sent = []; send(m) { this.sent.push(JSON.parse(m)) } }
  const hosted = () => {
    const ch = { ctl: new Channel(), down: new Channel(), up: new Channel() }
    const pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 256 << 10 }, connectionState: 'connected', close() {} })
    const door = open = admitted(pc, ch, { you: 'ada', name: 'Ada' }, null), l = link('/world', door)
    return { door, ch, l, ctl: (text) => ch.ctl.dispatchEvent(Object.assign(new Event('message'), { data: text })), off: () => l.clock() * 1000 - Date.now() }
  }
  // (Settled before it is closed: the line's request is on its way by then, and goes with the door.)
  const h = hosted(); await settle()
  const ping = h.ch.ctl.sent.find((m) => m.ping !== undefined).ping, near = (by) => assert.ok(Math.abs(h.off() - by) < 50, `${h.off()} ms, and ${by} was due`)
  // Answers to nothing that was asked: what they say of when is not taken for it.
  for (const said of ['{"pong":-1e309,"at":0}', '{"pong":-1e23,"at":0}', `{"pong":-1e23,"at":${Date.now()}}`, `{"pong":${ping + 1},"at":${Date.now() + 5000}}`, `{"pong":0,"at":${Date.now() + 5000}}`]) { h.ctl(said); assert.equal(h.door.time(), null, said); near(0) }
  h.ctl(`{"pong":${ping},"at":${Date.now() + 5000}}`); near(5000)
  h.ctl(`{"pong":${ping},"at":${Date.now() + 90_000}}`); near(5000) // the same one again
  h.door.lost('the next')
  // An answer to a real ping, with a time that is none.
  for (const at of ['1e300', '-1e309', '1e309', '0', '5e22', '"now"', 'null', String(Date.now() + 11 * 365.25 * 86_400_000)]) {
    const g = hosted(); await settle()
    const n = g.ch.ctl.sent.find((m) => m.ping !== undefined).ping
    g.ctl(`{"pong":${n},"at":${at}}`)
    assert.equal(g.door.time(), null, `at ${at}`)
    const clock = g.l.clock(); assert.ok(Number.isFinite(clock) && clock + 1 !== clock)
    g.door.lost('the next')
  }
  // The stamp on "now" is a host's word as well.
  for (const stamp of [NaN, Infinity, 5e22, -1e23]) {
    const l = link('/world', { you: 'ada', pin: null, lost() {}, fetch: async () => new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(Buffer.concat([frame(GROUND, 0, json({ release: null })), frame(NOW, 0, Buffer.from(Float64Array.of(stamp).buffer))]))) })) })
    await settle()
    assert.equal(l.live, true); assert.ok(Math.abs(l.clock() * 1000 - Date.now()) < 50, `a stamp of ${stamp}: ${l.clock()}`)
  }
})
