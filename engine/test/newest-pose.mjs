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
import { Drain, Newest, Reader } from '../serve/newest.mjs'
import { arg } from './kit.mjs'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const frame = (kind, n, body) => Buffer.concat([Buffer.from(Uint32Array.of(kind, n, body.length).buffer), body])
const json = (kind, n, v) => frame(kind, n, Buffer.from(JSON.stringify(v)))
const f32 = (v) => new Uint32Array(Float32Array.of(v).buffer)[0]
/** A record of the solver's (told.ts): its kind, how many words, and those. */
const record = (tag, ...w) => [tag, w.length, ...w]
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
  label = 'down'; readyState = 'open'; bufferedAmountLowThreshold = 0; got = []; unsent = []; speed = Infinity; owes = 0
  get bufferedAmount() { return Math.max(0, this.owes - room) }
  send(b) { this.unsent.push(Buffer.from(b)); this.owes += b.length }
  /** `ms` of the line go by. */
  pass(ms) {
    const was = this.bufferedAmount
    for (let left = this.speed * ms; this.unsent.length && left > 0;) { const b = this.unsent.shift(); left -= b.length; this.owes -= b.length; this.got.push(b.subarray(4)) }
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
globalThis.WebSocket = class { static last; readyState = 1; constructor() { globalThis.WebSocket.last = this; setTimeout(() => this.onopen?.()) } send() {} close() {} }
const { door } = await import(arg('door', '../door.mjs'))

test('a page whose line stops and comes back is behind by what the line held, and misses nothing', async (t0) => {
  const folder = mkdtempSync(join(tmpdir(), 'newest-')), streams = []
  const world = createServer((q, r) => { if (q.url.startsWith('/world/stream')) { r.writeHead(200); streams.push(r) } else r.end('{}') })
  await new Promise((r) => world.listen(0, '127.0.0.1', r))
  const at = `http://127.0.0.1:${world.address().port}`, d = door({ world: at, master: at, name: 'Fern', pin: 'town', keep: join(folder, 'door.json'), stun: [] })
  t0.after(() => { d.close(); world.close(); world.closeAllConnections(); rmSync(folder, { recursive: true, force: true }) })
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
  assert.ok(ctl.sent.some((m) => m.includes('"welcome"')), `let in: ${ctl.sent}`)
  up.says(JSON.stringify({ n: 0, m: 'GET', p: '/world/stream?from=0', k: 0 }))
  await wait(50)
  const line = setInterval(() => down.pass(5), 5)
  streams[0].write(Buffer.concat([json(GROUND, 0, {}), words(LOG, 0, [BODIES, 0, 0, 0], ...Array.from({ length: BODIES }, (_, i) => born(i + 1))), frame(NOW, 1, Buffer.alloc(8))]))
  let t = 0, stopped = 0
  for (const out of day()) {
    if (t++ === 20) { down.speed = 0; stopped = down.got.length }
    streams[0].write(Buffer.concat(out)); await wait(10)
  }
  const size = Buffer.concat(down.unsent).length
  down.speed = 4000
  await wait(1500)
  clearInterval(line)
  const got = heard(Buffer.concat(down.got)), before = heard(Buffer.concat(down.got.slice(0, stopped)))
  got.log.shift()
  whole(got)
  const old = got.states.slice(before.states.length).reduce((n, s) => n + s, 0)
  assert.ok(old < (256 << 10) + 64 * 1024, `${old >> 10} KB of places were sent into a line that had stopped (${size >> 10} KB in all)`)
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
  res.write(Buffer.alloc(20 << 20))
  const reader = new Reader(res, (w) => { why.push(w); res.destroyed = true }), done = frame(ECHO, 0, Buffer.alloc(1 << 20))
  for (let i = 0; i < 7; i++) reader.tell(ECHO, done)
  assert.deepEqual(why, [])
  for (let i = 0; i < 20; i++) reader.tell(ECHO, done)
  assert.equal(why.length, 1)
  assert.match(why[0], /fell 8 MB behind/)
  assert.ok(res.writableLength < 30 << 20)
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
/** 1.5 KB asked for 30 times a second of a line that pays `speed` bytes a ms: how old what arrives is, ms, by the second. */
function lags(speed, seconds) {
  const line = new Drain(256 << 10), late = []
  let owed = 0
  for (let now = 0; now < seconds * 1000; now += 33) {
    owed = Math.max(0, owed - speed * 33)
    line.look(now, Math.max(0, owed - line.room))
    if (!line.behind) { line.sent(1500); owed += 1500; late.push(owed / speed) }
  }
  return late
}
test('a line that keeps up is never held back, and one that does not is found out and then kept near', () => {
  assert.equal(lags(1000, 60).length, Math.ceil(60_000 / 33))
  for (const speed of [30, 40]) {
    const slow = lags(speed, 300), sorted = slow.toSorted((a, b) => a - b), half = sorted[sorted.length >> 1]
    assert.ok(half < 1000, `at ${speed} bytes a ms, half of what comes is ${half.toFixed(0)} ms old or less`)
    assert.ok(sorted.at(-1) < (270 << 10) / speed, `the oldest is ${sorted.at(-1).toFixed(0)} ms: more than the line holds unseen`)
    assert.ok(slow.length * 1500 > 0.7 * speed * 300_000, `${slow.length} sent: the line stood idle`)
  }
})
