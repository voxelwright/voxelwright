// A reader that falls behind is sent the newest of where things are and all of what is said once (#2387): serve/newest.mjs,
// through the real door (door.mjs `flush`) and as a world's own reader. The line is played by hand: channels that hold
// what SCTP would (`room` bytes nobody sees, then `bufferedAmount`) and deliver at the speed the test says. No network.
//
//   node --test --test-force-exit --experimental-test-module-mocks test/newest-pose.mjs
// (Without --test, `--door ../other.mjs` runs another copy of the door, to see the first of these fail on an older one.)
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { BLOW, ECHO, GROUND, HERE, LOG, NOW, SAID, STATE } from '../page/frames.ts'
import { createTyres, hearTyres } from '../page/living/tyres.ts'
import { read } from '../page/told.ts'
import { PROTO, signed } from '../page/wire.ts'
import { admitted } from '../page/door.ts'
import { Line, Newest, Reader } from '../serve/newest.mjs'
import { arg } from './kit.mjs'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const frame = (kind, n, body) => Buffer.concat([Buffer.from(Uint32Array.of(kind, n, body.length).buffer), body])
const json = (kind, n, v) => frame(kind, n, Buffer.from(JSON.stringify(v)))
const f32 = (v) => new Uint32Array(Float32Array.of(v).buffer)[0]
/** A record of the solver's (told.ts): its kind, how many words, and those. */
const record = (tag, ...w) => [tag, w.length, ...w]
/** (A STATE frame's number is when it is of.) */
const words = (kind, n, counts, ...records) => frame(kind, n, Buffer.from(Uint32Array.from([...counts, ...records.flat()]).buffer))
const born = (id) => record(2, id, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0), gone = (id) => record(3, id, 0, 0, 0, 0, 0, 0, 0)
const pose = (id, tick) => [id, f32(tick), 0, 0, 0, 0, 0, f32(1)]
const struck = (tick) => record(10, tick, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)

const BODIES = 1200, TICKS = 240
/** A world's day: bodies that move, one after another come to rest or are taken out, people about, things done and blows. */
function* day() {
  let log = 1
  const rests = (id) => 30 + (id * 37) % 200, taken = (id) => (id % 9 === 0 ? 40 + (id * 53) % 190 : Infinity)
  for (let t = 0; t < TICKS; t++) {
    const out = [], leave = [], places = []
    for (let id = 1; id <= BODIES; id++) {
      if (taken(id) === t) leave.push(gone(id))
      else if (t <= rests(id) && t < taken(id)) places.push(...pose(id, t))
    }
    if (leave.length) out.push(words(LOG, log++, [BODIES, 0, 0, 0], ...leave))
    if (t % 15 === 0) out.push(json(ECHO, log++, { by: 'ada', blast: [t, 0, 0] }))
    if (t % 25 === 0) out.push(json(BLOW, 0, { by: 'ada', t }))
    out.push(words(STATE, 0, [BODIES, 0, 0, t === 100 ? 1 : 0], ...(t % 10 === 0 ? [struck(t)] : []), ...(places.length ? [record(5, ...places)] : [])))
    if (t < 200) for (const by of ['bo', 'cy', 'di']) out.push(json(HERE, 0, { by, at: [t, 0, 0] }))
    if (t % 40 === 0) out.push(json(SAID, 0, { by: 'bo', text: `${t}` }))
    yield out
  }
}
/** What a page made of the frames it was sent. */
function heard(bytes) {
  const got = { log: [], blasts: [], blows: [], struck: [], said: [], released: 0, poses: new Map(), late: [], people: new Map(), states: [] }, out = new Set()
  let at = 0
  for (; at + 12 <= bytes.length;) {
    const kind = bytes.readUInt32LE(at), n = bytes.readUInt32LE(at + 4), size = bytes.readUInt32LE(at + 8), body = bytes.subarray(at + 12, at + 12 + size)
    at += 12 + size
    if (kind === LOG || kind === ECHO) got.log.push(n)
    if (kind === ECHO) got.blasts.push(JSON.parse(body).blast[0])
    if (kind === BLOW) got.blows.push(JSON.parse(body).t)
    if (kind === HERE) { const h = JSON.parse(body); got.people.set(h.by, h.at[0]) }
    if (kind === SAID) { const s = JSON.parse(body); got.said.push([Number(s.text), got.people.get(s.by)]) }
    if (kind !== LOG && kind !== STATE) continue
    const w = new Uint32Array(Uint8Array.from(body).buffer), told = read(w.slice(4))
    got.released += w[3]
    for (const g of told.gone) out.add(g.id)
    for (const s of told.struck) got.struck.push(s.a)
    for (const m of told.moves) { if (out.has(m.id)) got.late.push(m.id); got.poses.set(m.id, m.pos[0]) }
    if (kind === STATE) got.states.push(size)
  }
  assert.equal(at, bytes.length, 'whole frames')
  return got
}
const all = heard(Buffer.concat([...day()].flat()))
/** All that is said once came, once and in order; and of where things are, the last of each. */
function whole(got) {
  assert.deepEqual(got.log, all.log, 'every kept frame, in order')
  assert.deepEqual(got.blasts, all.blasts, 'everything done')
  assert.deepEqual(got.blows, all.blows, 'every blow')
  assert.deepEqual(got.struck, all.struck, 'every strike that rode with places')
  assert.equal(got.released, 1, 'that what was asked for is done, once')
  assert.deepEqual(got.said, all.said, 'who speaks is first where they speak')
  assert.deepEqual(got.late, [], 'no place of a body that is gone')
  assert.deepEqual([...got.people].sort(), [...all.people].sort(), 'where each person is')
  const lost = [...all.poses].filter(([id, t]) => got.poses.get(id) !== t && !(id % 9 === 0)).map(([id]) => id)
  assert.deepEqual(lost, [], 'where each body came to rest')
}

// ── Through the door ──
/** What the transport takes unseen: libdatachannel's own 1 MiB until the door says less. */
let room = 1 << 20
class Down extends EventTarget {
  label = 'down'; readyState = 'open'; bufferedAmountLowThreshold = 0; got = []; unsent = []; speed = Infinity; owes = 0; way = 0; coming = []; came = 0; word = 0; onword = null; next = 0
  get bufferedAmount() { return Math.max(0, this.owes - room) }
  send(b) { this.unsent.push(Buffer.from(b)); this.owes += b.length }
  /** `ms` of the line go by. What has gone comes `way` ms later, and the page's word of it (`onword`), a tenth of a second apart at least, `way` after that. */
  pass(ms) {
    const was = this.bufferedAmount, now = performance.now()
    for (let left = this.speed * ms; this.unsent.length && left > 0;) { const b = this.unsent.shift(); left -= b.length; this.owes -= b.length; this.coming.push([now + this.way, b]) }
    while (this.coming[0]?.[0] <= now) { const b = this.coming.shift()[1]; this.came += b.length; this.got.push(b.subarray(4)); this.oncome?.(b.subarray(4), now) }
    if (this.onword && this.came > this.word && now >= this.next) { this.next = now + 100; const came = this.word = this.came; setTimeout(() => this.onword(came), this.way) }
    if (was > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.dispatchEvent(new Event('bufferedamountlow'))
  }
}
class Plain extends EventTarget { readyState = 'open'; sent = []; constructor(label) { super(); this.label = label } send(m) { this.sent.push(m) } says(data) { this.dispatchEvent(Object.assign(new Event('message'), { data })) } }
const PRINT = Array.from({ length: 32 }, () => 'AB').join(':')
const SDP = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', `a=fingerprint:sha-256 ${PRINT}`, 'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefgh', ''].join('\r\n')
const peers = []
class Peer extends EventTarget {
  sctp = { maxMessageSize: 256 << 10 }; connectionState = 'connected'; iceGatheringState = 'complete'; localDescription = { sdp: SDP }
  constructor() { super(); peers.push(this) }
  async setRemoteDescription() {} async createAnswer() { return {} } async setLocalDescription() {} async getStats() { return new Map() }
  selectedCandidatePair() { return { local: { address: '192.0.2.1' }, remote: { address: '192.0.2.2' } } }
  close() { this.connectionState = 'closed' }
}
mock.module('node-datachannel/polyfill', { namedExports: { RTCPeerConnection: Peer } })
mock.module('node-datachannel', { namedExports: { setSctpSettings: (s) => { room = s.sendBufferSize ?? room } } })
globalThis.WebSocket = class { static last; readyState = 1; constructor() { globalThis.WebSocket.last = this; setTimeout(() => this.onopen?.()) } send() {} close() { this.onclose?.() } }
const { door } = await import(arg('door', '../door.mjs'))

/** A door with one page let in and its stream open: `says`, whether it is a page that says what it has got. */
async function joined(t0, says) {
  const folder = mkdtempSync(join(tmpdir(), 'newest-')), streams = [], fine = Buffer.alloc(1 << 20, 'cells of a look')
  const world = createServer((q, r) => { if (q.url.startsWith('/world/stream')) { r.writeHead(200); streams.push(r) } else if (q.url.startsWith('/world/fine/')) r.end(fine); else r.end('{}') })
  await new Promise((r) => world.listen(0, '127.0.0.1', r))
  globalThis.WebSocket.last = undefined
  const ticking = new Set(), { setInterval: every, clearInterval: stop } = globalThis
  globalThis.setInterval = (...a) => { const i = every(...a); ticking.add(i); return i }
  globalThis.clearInterval = (i) => { ticking.delete(i); stop(i) }
  const at = `http://127.0.0.1:${world.address().port}`, d = door({ world: at, master: at, name: 'Fern', pin: 'town', keep: join(folder, 'door.json'), stun: [] })
  const close = () => { d.close(); globalThis.setInterval = every; globalThis.clearInterval = stop; return ticking.size }
  t0.after(() => { close(); clearInterval(line); world.close(); world.closeAllConnections(); rmSync(folder, { recursive: true, force: true }) })
  for (let i = 0; !globalThis.WebSocket.last && i < 100; i++) await wait(10)
  await wait(50)
  globalThis.WebSocket.last.onmessage({ data: JSON.stringify({ offer: { n: 1, sdp: SDP } }) })
  await wait(50)
  const pc = peers.at(-1), ctl = new Plain('ctl'), up = new Plain('up'), down = new Down()
  for (const channel of [ctl, up, down]) pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel }))
  for (const channel of [ctl, up, down]) channel.dispatchEvent(new Event('open'))
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  ctl.says(JSON.stringify({ hello: { proto: PROTO, pin: 'town', name: 'Ada', key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), sig: sign('sha256', Buffer.from(signed(PRINT)), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') } }))
  await wait(50)
  const welcome = ctl.sent.map((m) => JSON.parse(m).welcome).find(Boolean)
  assert.ok(welcome, `let in: ${ctl.sent}`)
  if (says) down.onword = (got) => ctl.says(JSON.stringify({ got }))
  up.says(JSON.stringify({ n: 0, m: 'GET', p: '/world/stream?from=0', k: 0 }))
  await wait(50)
  let was = performance.now()
  const line = every(() => { const now = performance.now(); down.pass(now - was); was = now }, 5)
  streams[0].write(Buffer.concat([json(GROUND, 0, {}), words(LOG, 0, [BODIES, 0, 0, 0], ...Array.from({ length: BODIES }, (_, i) => born(i + 1))), frame(NOW, 1, Buffer.alloc(8))]))
  return { ctl, up, down, welcome, world: streams[0], fine, close }
}
for (const says of [true, false]) test(`a page${says ? '' : ' from before pages said what they have got,'} whose line stops and comes back is behind by what the line held, and misses nothing`, async (t0) => {
  const { down, world } = await joined(t0, says)
  let t = 0, stopped = 0
  for (const out of day()) {
    if (t++ === 20) { down.speed = 0; stopped = down.got.length }
    world.write(Buffer.concat(out)); await wait(10)
  }
  const size = Buffer.concat(down.unsent).length
  down.speed = 4000
  await wait(1500)
  const got = heard(Buffer.concat(down.got)), before = heard(Buffer.concat(down.got.slice(0, stopped)))
  got.log.shift()
  whole(got)
  const old = got.states.slice(before.states.length).reduce((n, s) => n + s, 0)
  assert.ok(old < (256 << 10) + 64 * 1024, `${old >> 10} KB of places were sent into a line that had stopped (${size >> 10} KB in all)`)
})
test('on a good line a burst of 2 MB holds places up until it has come, and not after', async (t0) => {
  const { down, world, welcome } = await joined(t0, true), at = []
  let burst = 0, last = 0
  down.speed = 6250; down.way = 30
  down.oncome = (b, now) => { if (b.length > 12 && b.readUInt32LE(0) === STATE) at.push(now); else if (burst && b.length > 10_000) last = now }
  for (let t = 0; t < 480; t++) {
    world.write(words(STATE, t, [40, 0, 0, 0], record(5, ...Array.from({ length: 40 }, (_, i) => pose(i + 1, t)).flat())))
    if (t === 300) { burst = performance.now(); for (let i = 0; i < 64; i++) world.write(frame(ECHO, 1 + i, Buffer.alloc(32 << 10, 'x'))) }
    await wait(16)
  }
  const again = at.find((t) => t > last) - last, later = at.filter((t) => t > last + 1000), gaps = later.slice(1).map((t, i) => t - later[i]).sort((a, b) => a - b)
  assert.ok(last > burst, 'the burst came')
  assert.ok(again < 300, `places came again ${again.toFixed(0)} ms after the burst had`)
  assert.ok(later.length > 30 && gaps[gaps.length >> 1] < 60 && gaps.at(-1) < 150, `a second later ${later.length} came, ${gaps[gaps.length >> 1].toFixed(0)} ms apart, ${gaps.at(-1).toFixed(0)} at most`)
  assert.equal(welcome.got, true, 'the door asks to be told')
})
test('a big reply goes in pieces that fit what the transport takes at once, and nothing of a closed door ticks on', async (t0) => {
  const { up, fine, close } = await joined(t0, true)
  up.says(JSON.stringify({ n: 7, m: 'GET', p: `/world/fine/${'a'.repeat(64)}`, k: 0 }))
  for (let i = 0; i < 100 && up.sent.filter((m) => typeof m !== 'string').length < 64; i++) await wait(10)
  const head = up.sent.map((m) => (typeof m === 'string' ? JSON.parse(m) : null)).find((h) => h?.n === 7), parts = up.sent.filter((m) => typeof m !== 'string')
  assert.equal(head.s, 200)
  assert.equal(parts.length, head.k)
  assert.ok(parts.every((p) => p.length <= 16 << 10), `pieces of ${Math.max(...parts.map((p) => p.length))} bytes`)
  assert.ok(Buffer.concat(parts).equals(fine), 'all of it, in order')
  assert.equal(close(), 0, 'intervals left')
})
test('a page says how much of the stream has come to a door that asks, a tenth of a second apart, and to an older door nothing', async () => {
  for (const asks of [true, false]) {
    const ch = { ctl: new Plain('ctl'), down: new Plain('down'), up: new Plain('up') }, pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 64 << 10 }, close() {} })
    const page = admitted(pc, ch, { you: 'ada', name: 'Ada', ...(asks ? { got: true } : {}) }, null)
    let sent = 0
    for (let i = 0; i < 25; i++) { ch.down.dispatchEvent(Object.assign(new Event('message'), { data: new ArrayBuffer(100 + i) })); sent += 100 + i; await wait(10) }
    await wait(150)
    const said = ch.ctl.sent.map((m) => JSON.parse(m).got).filter((n) => n !== undefined)
    if (asks) assert.ok(said.at(-1) === sent && said.length >= 2 && said.length <= 5, `${said} of ${sent}`)
    else assert.deepEqual(said, [])
    await wait(150)
    assert.equal(ch.ctl.sent.filter((m) => m.includes('"got"')).length, said.length, 'nothing is said while nothing comes')
    page.lost('the check is over')
  }
})

// ── A world's own reader ──
/** A response that takes nothing until it is let. */
class Slow extends EventEmitter {
  destroyed = false; writableLength = 0; waiting = []; got = []; stopped = false
  write(b) { this.waiting.push(b); this.writableLength += b.length; if (!this.stopped) this.go() }
  go() { this.stopped = false; this.got.push(...this.waiting.splice(0)); this.writableLength = 0; this.emit('drain') }
}
const kinds = (f) => f.readUInt32LE(0)
test('a reader of the world that stops and comes back misses nothing either, and a world gone quiet still says where all came to rest', () => {
  const res = new Slow(), reader = new Reader(res, assert.fail)
  let t = 0, held = 0
  for (const out of day()) {
    if (t++ === 20) res.stopped = true
    for (const f of out) if ([STATE, HERE].includes(kinds(f))) reader.show(kinds(f), f); else reader.tell(kinds(f), f)
    held = Math.max(held, res.writableLength)
  }
  assert.ok(held < 200 << 10, `${held >> 10} KB waited`)
  res.go()
  whole(heard(Buffer.concat(res.got)))
})
test('a reader that takes nothing is let go, with a reason, once so much has gathered; what it was given at first does not count', () => {
  const res = new Slow(), why = []
  res.stopped = true
  res.write(Buffer.alloc(100 << 20))
  const reader = new Reader(res, (w) => { why.push(w); res.destroyed = true }), done = frame(ECHO, 0, Buffer.alloc(1 << 20))
  for (let i = 0; i < 60; i++) reader.tell(ECHO, done)
  assert.deepEqual(why, [])
  for (let i = 0; i < 20; i++) reader.tell(ECHO, done)
  assert.equal(why.length, 1)
  assert.match(why[0], /fell 64 MB behind/)
  assert.ok(res.writableLength < 170 << 20)
})
test('the biggest ask, told twice at once, lets go of nobody who reads: not of one up to date, nor of one still taking a long history', async (t0) => {
  const biggest = Buffer.alloc(8 << 20, 'x'), why = []
  let reader = null
  const server = createServer((q, r) => { r.writeHead(200); r.flushHeaders(); for (let i = 0; i < Number(q.url.slice(1)); i++) r.write(Buffer.alloc(1 << 20)); reader = new Reader(r, (w) => { why.push(w); r.destroy() }) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t0.after(() => { server.close(); server.closeAllConnections() })
  for (const history of [0, 40]) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/${history}`), read = r.body.getReader(), due = (history << 20) + 3 * (12 + biggest.length)
    // (Of a long history it has read nothing yet.)
    if (!history) await wait(20)
    for (const kind of [ECHO, LOG, ECHO]) reader.tell(kind, frame(kind, 0, biggest))
    let came = 0
    while (came < due) { const { value, done } = await read.read(); if (done) break; came += value.length }
    assert.deepEqual(why, [])
    assert.equal(came, due)
    await read.cancel()
  }
})
test('what is sent of places says when the newest of them is of', () => {
  const held = new Newest(), at = (f) => f.readUInt32LE(4)
  held.hold(STATE, words(STATE, 4_000_000_001, [2, 0, 0, 0], record(5, ...pose(1, 5))))
  const once = held.hold(STATE, words(STATE, 4_000_000_017, [2, 0, 0, 0], struck(3), record(5, ...pose(2, 6))))
  assert.equal(at(once), 4_000_000_017)
  assert.equal(at(held.take()[0]), 4_000_000_017)
})

// ── What is joined ──
test('two answers of a car\'s tyres made one are heard as the two would be, and a landing between them is not lost', () => {
  let seed = 7
  const word = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const wheels = (on) => [9, 4 | on << 8, ...Array.from({ length: 12 }, word)]
  const heardOf = (frames) => { const t = createTyres(); for (const f of frames) for (const w of read(new Uint32Array(Uint8Array.from(f.subarray(28)).buffer)).wheels) hearTyres(t, w.words); return { now: t.now, landed: t.landed, aloft: t.aloft } }
  for (let i = 0; i < 200; i++) {
    const two = [i % 3 ? 4 : 0, i % 5 ? 3 : 0].map((on) => words(STATE, 0, [1, 0, 0, 0], record(21, ...wheels(on)))), held = new Newest()
    const joined = [...two.map((f) => held.hold(STATE, f)).filter(Boolean), ...held.take()]
    assert.deepEqual(heardOf(joined), heardOf(two), `the pair ${i}`)
  }
})
test('a body cut and born again is not put where it was before the cut', () => {
  const held = new Newest()
  held.hold(STATE, words(STATE, 0, [2, 0, 0, 0], record(5, ...pose(1, 5), ...pose(2, 6))))
  held.ahead(LOG, words(LOG, 0, [2, 0, 0, 0], born(1)))
  assert.deepEqual(read(new Uint32Array(Uint8Array.from(held.take()[0].subarray(28)).buffer)).moves.map((m) => m.id), [2])
  assert.deepEqual(held.take(), [])
})

// ── How far behind a line is ──
/**
 * A line played by hand, a step of the world's (16 ms) at a time: `speed(t)` bytes a ms, `way` ms each way, places of
 * `size` bytes, bursts of what is said once at [ms, bytes], and the page's word of what came every 100 ms. Answers with
 * each telling of places: when it went and how old it was when it came.
 */
function played({ speed, way, size = 1500, bursts = [], seconds, line = new Line(), says = true }) {
  const out = [], coming = [], words = [], queue = [...bursts]
  let free = 0, total = 0, came = 0, word = 0, told = -100, placed = -100, most = 0
  const send = (now, bytes, places) => {
    // (In the pieces it goes in.)
    for (let left = bytes; left > 0; left -= 16384) { const b = Math.min(left, 16384); free = Math.max(now, free) + b / speed(Math.max(now, free)); total += b; coming.push([free + way, total]); line.sent(b, now) }
    if (places) out.push({ at: now, age: free + way - now })
  }
  for (let now = 0; now < seconds * 1000; now++) {
    while (coming[0]?.[0] <= now) came = coming.shift()[1]
    if (came > word && now - told >= 100) { word = came; told = now; words.push([now + way, came]) }
    while (words[0]?.[0] <= now) { const w = words.shift(); if (says) line.heard(w[1], now) }
    if (now % 16) continue
    while (queue[0]?.[0] <= now) send(now, queue.shift()[1], false)
    if (now - placed >= 28 && !line.behind(now, 0)) { send(now, size, true); placed = now }
    most = Math.max(most, line.stretches.length)
  }
  return { out, line, most }
}
const middle = (list) => list.toSorted((a, b) => a - b)[list.length >> 1]
const during = (out, from, to) => out.filter((p) => p.at >= from && p.at < to)
test('on a good line places are never held back, and a burst is forgotten once it has come', () => {
  const good = { speed: () => 6250, way: 30, seconds: 40 }, calm = played(good).out, { out } = played({ ...good, bursts: [[10_000, 2 << 20]] })
  assert.ok(calm.slice(1).every((p, i) => p.at - calm[i].at === 32), 'one every other step')
  const over = 10_000 + (2 << 20) / 6250 + 30, next = out.find((p) => p.at + p.age > over && p.at > 10_000)
  assert.ok(next.at + next.age - over < 300, `places come again ${(next.at + next.age - over).toFixed(0)} ms after the burst`)
  const later = during(out, over + 1000, 40_000)
  assert.ok(later.slice(1).every((p, i) => p.at - later[i].at === 32), 'a second later it is as if nothing had been')
})
test('a line that is too slow for all of it is kept near, for minutes on end', () => {
  // (The last is asked for three and a half times what it carries: it is filled further before the page's word can say so.)
  for (const [speed, size, most] of [[60, 4500, 500], [30, 1500, 500], [40, 4500, 800]]) {
    const { out, line } = played({ speed: () => speed, way: 75, size, seconds: 300 }), first = middle(during(out, 5000, 60_000).map((p) => p.age)), end = middle(during(out, 240_000, 300_000).map((p) => p.age))
    assert.ok(first < most && end < first + 60, `at ${speed} bytes a ms: ${first.toFixed(0)} ms old in the first minute, ${end.toFixed(0)} in the fifth`)
    assert.ok(out.length * size > 0.6 * speed * 300_000, `${(100 * out.length * size / speed / 300_000).toFixed(0)}% of the line was used`)
    assert.ok(line.quick < 2 * 75 + size / speed + 100, `the quickest crept up to ${line.quick}`)
  }
})
test('a line that falls to half a megabit and recovers is kept near, and is a good line again at once', () => {
  const { out } = played({ speed: (t) => (t > 10_000 && t < 40_000 ? 62 : 6250), way: 30, size: 4500, seconds: 60 })
  const slow = during(out, 10_500, 39_500).map((p) => p.age).sort((a, b) => a - b), after = during(out, 41_000, 60_000)
  assert.ok(slow[slow.length >> 1] < 500 && slow.at(-1) < 1000, `${slow[slow.length >> 1].toFixed(0)} ms old while it was slow, ${slow.at(-1).toFixed(0)} at most`)
  assert.ok(after.slice(1).every((p, i) => p.at - after[i].at === 32), 'as before it fell')
})
test('a way that becomes longer is found out, though something is said once all the while', () => {
  const line = new Line(), { out } = played({ line, speed: () => 6250, way: 30, seconds: 1 })
  assert.ok(out.length > 25)
  const far = played({ line: Object.assign(new Line(), { quick: 60, says: true }), speed: () => 6250, way: 150, seconds: 30, bursts: Array.from({ length: 1800 }, (_, i) => [i * 16, 100]) }).out
  const later = during(far, 10_000, 30_000)
  assert.ok(later.length > 0.95 * 20_000 / 32, `${later.length} in twenty seconds`)
})
test('a page that says what cannot be, or nothing more, moves nothing and makes the door keep no more', () => {
  const line = new Line()
  line.sent(1000, 0); line.heard(5000, 10); line.heard(-1, 10); line.heard(NaN, 10)
  assert.ok(!line.says && line.got === 0)
  line.heard(1000, 60); line.heard(500, 70)
  assert.equal(line.got, 1000)
  for (let now = 100; now < 60_000; now += 16) line.sent(1000, now)
  assert.ok(line.stretches.length <= 256 && line.behind(60_000, 0))
  line.heard(line.total, 60_010)
  assert.ok(line.stretches.length === 0 && !line.behind(60_010, 0))
})
