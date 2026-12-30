// How far a stranger's word of where they are is taken (#2460, rules/honest-place.ts). Somebody walks, sprints, falls,
// flies, is thrown and gets out of a car at speed, and their page tells of it ten times a second over lines that hold
// tellings up, stand still for two seconds and lose some: never refused. A page that says what nobody can do is, by the
// rule, by the page's own line (page/link.ts) and by a real world behind a real door. The lines are played by hand from
// seeds. No browser and no network but this machine's.
//
//   node --test --test-force-exit --experimental-test-module-mocks test/honest-place.mjs
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { serve } from './kit.mjs'
import { AS_IT_IS, CANOPY, jumpSpeedOf } from '../page/person.ts'
import { link } from '../page/link.ts'
import { PROTO, signed } from '../page/wire.ts'
import { honestPlaces, leapt, SETTLES, TRAVEL_EVERY, WAYS } from '../rules/honest-place.ts'

const random = (seed) => () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
/** Waits for what comes over a real line, however busy the machine is; the assert that follows says what is missing. */
const until = async (done, ms = 10000) => { for (const end = Date.now() + ms; !done() && Date.now() < end;) await wait(10) }
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
const PULL = 98, TOWER = 3260

/** Lines a telling goes over: a steady one, late and uneven ones, one that stands still for two seconds now and then, and one that also loses some. */
const LINES = [
  { name: 'good', late: 0 }, { name: 'uneven', late: 300 },
  { name: 'stalling', late: 300, stall: 2000 }, { name: 'losing', late: 300, stall: 2000, lose: 0.15 },
]
/**
 * Plays `s` seconds of `where(seconds)` over a line, as page/link.ts tells it: every tenth of a second, saying a leap of its
 * own as travel, and once it hears that it is held. Answers how often it was refused, and the longest it was held.
 */
function play(where, s, line, seed, { travels = true, first = null, from = 0 } = {}) {
  const next = random(seed), places = honestPlaces(), sent = []
  let free = 0, still = next() * 4000
  const way = (t) => {
    if (line.stall && t >= still) { free = Math.max(free, still + line.stall); still = t + (line.every ?? 5000) + next() * 4000 }
    return (free = Math.max(free, t + next() * line.late))
  }
  // What is told is made as it goes, for whether it was held is heard by the page as its answers come back.
  let journeys = 1, was = null, at = first, refused = 0, held = 0, longest = 0
  const words = []
  const deliver = (until) => {
    while (sent.length && sent[0].due <= until) {
      const m = sent.shift(), now = from + m.due, has = places.heard('ada', { from: at ?? undefined, to: m.to, now, ...(travels ? { travel: m.travel } : {}) })
      at = [...has]
      const no = places.held('ada')
      if (no) { refused++; held ||= m.due } else { if (held) longest = Math.max(longest, m.due - held); held = 0 }
      words.push({ due: m.due + 50 + next() * line.late, no, travel: m.travel })
    }
  }
  if (first) places.carried('ada', first, from, journeys)
  for (let t = 0; t < s * 1000; t += 100) {
    deliver(t)
    for (const w of words.splice(0)) if (w.due > t) words.push(w); else if (w.no && w.travel === journeys) journeys++
    const to = where(t / 1000)
    if (was && leapt(was, to, 0.1)) journeys++
    was = to
    const due = way(t)
    if (!line.lose || next() > line.lose) sent.push({ due, to, travel: journeys })
  }
  deliver(Infinity)
  return { refused, longest, at, places }
}

/** Along x at `v`, over ground that goes up and down a little, turning back now and then as people do. */
const along = (v) => (t) => { const leg = 20, u = t % (2 * leg); return [v * (u < leg ? u : 2 * leg - u), 3 * Math.sin(t), 0] }
/** Off something `high` at `v` along: down as anything falls, then on along the ground. */
const falling = (high, v) => (t) => { const land = Math.sqrt(2 * high / PULL); return t < 3 ? [0, high, 0] : [v * (t - 3), Math.max(0, high - PULL / 2 * (t - 3) ** 2), v ? 0 : Math.min(t - 3 - land, 0)] }
/** Going at `v` (along) and `up`, thrown: they come down again, and slide to a stop. */
const thrown = (v, up) => (t) => { const u = Math.max(0, t - 2), air = 2 * up / PULL, slows = 60, s = Math.max(0, u - air), stop = v / slows; return [v * Math.min(u, air) + v * Math.min(s, stop) - slows / 2 * Math.min(s, stop) ** 2, Math.max(0, up * u - PULL / 2 * u * u), 0] }
const HONEST = {
  'walking': along(AS_IT_IS.pace * 0.32), 'sprinting': along(AS_IT_IS.pace),
  'sprinting and jumping': (t) => { const v = jumpSpeedOf({}), u = t % (2 * v / PULL); return [AS_IT_IS.pace * t, v * u - PULL / 2 * u * u, 0] },
  'falling from the tallest roof': falling(TOWER, AS_IT_IS.pace),
  'falling from as high as a jetpack goes': falling(12_000, 570),
  'under a parachute': (t) => [CANOPY.glide * t, Math.max(0, TOWER - CANOPY.sink * t), 0],
  'on a jetpack, boosting': along(780), 'on a jetpack, straight up': (t) => [0, Math.min(12_000, 920 * t), 0],
  'thrown by a blast': thrown(300, 400), 'thrown by the fastest car': thrown(837, 200),
  'swinging on a rope as long as a street is wide': (t) => { const a = 1.2 * Math.sin(Math.sqrt(PULL / 200) * t); return [200 * Math.sin(a), 200 * (1 - Math.cos(a)), 0] },
}

test('whatever anybody can do is never refused, on any line', () => {
  let tellings = 0
  for (const [what, where] of Object.entries(HONEST)) for (const line of LINES) for (let seed = 1; seed <= 40; seed++) {
    const r = play(where, 30, line, seed)
    tellings += 300
    assert.equal(r.refused, 0, `${what}, ${line.name} line, seed ${seed}: refused ${r.refused} times`)
  }
  console.log(`  ${tellings} tellings, none refused`)
})

test('getting out of a car at speed is never refused, wherever the world has the car by then', () => {
  for (const line of LINES) for (let seed = 1; seed <= 40; seed++) {
    // (The page is ahead of the world's car, or behind it, by up to a third of a second.)
    const off = (random(seed + 99)() * 2 - 1) * 280
    const r = play((t) => thrown(837, 0)(t + 2), 15, line, seed, { first: [off, 0, 0] })
    assert.equal(r.refused, 0, `${line.name} line, seed ${seed}`)
  }
})

test('one who rides is where the world has them, and gets off there', () => {
  const places = honestPlaces()
  places.heard('ada', { to: [0, 0, 0], now: 0, travel: 1 })
  for (let t = 100; t <= 60_000; t += 100) places.carried('ada', [t * 0.8, 0, 0], t, 1)
  assert.equal(places.honest('ada', 60_000), true, 'a ride is no travel')
  assert.deepEqual(places.heard('ada', { from: [48_000, 0, 0], to: [48_030, 0, 5], now: 60_100, travel: 1 }), [48_030, 0, 5])
  assert.deepEqual(places.heard('ada', { from: [48_030, 0, 5], to: [0, 0, 0], now: 60_200, travel: 1 }), [48_030, 0, 5], 'and is judged again')
})

test('a jump of 200 m is refused, and they stay where they were', () => {
  for (const [x, z] of [[2000, 0], [0, -2000], [1500, 1500]]) {
    const places = honestPlaces()
    for (let t = 0; t <= 60_000; t += 100) places.heard('eve', { from: [0, 0, 0], to: [0, 0, 0], now: t, travel: 7 })
    assert.equal(places.honest('eve', 60_000), true)
    assert.deepEqual(places.heard('eve', { from: [0, 0, 0], to: [x, 0, z], now: 60_100, travel: 7 }), [0, 0, 0])
    assert.equal(places.held('eve'), true)
    assert.equal(places.honest('eve', 60_100), false, 'nobody held is near anything')
    assert.deepEqual(places.heard('eve', { from: [0, 0, 0], to: [10, 0, 0], now: 60_200, travel: 7 }), [10, 0, 0], 'back where they were, they are believed again')
  }
})

test('creeping at three times the top speed is refused, and gains nothing over going as fast as anybody may', () => {
  const places = honestPlaces(), v = WAYS.along.fast * 3, s = 60
  let at = [0, 0, 0], refused = 0
  for (let t = 0; t <= s * 1000; t += 100) { at = places.heard('eve', { from: at, to: [v * t / 1000, 0, 0], now: t, travel: 7 }); if (places.held('eve')) refused++ }
  assert.ok(refused > 100, `refused ${refused} times of 600`)
  assert.ok(at[0] <= WAYS.along.fast * s + WAYS.along.holds, `${at[0] / 10} m in a minute`)
})

test('travel is granted once in ten seconds, and nobody is near anything for three after it', () => {
  for (const says of [true, false]) {
    const places = honestPlaces(), took = []
    let at = [0, 0, 0]
    // (Ten kilometres further off each second, saying so each time; a page from before travel was said says nothing.)
    for (let t = 0; t < 60_000; t += 1000) {
      const to = [t * 100, 0, 0], has = places.heard('eve', { from: at, to, now: t, ...(says ? { travel: t } : {}) })
      if (has === to && t) { took.push(t); assert.equal(places.honest('eve', t + SETTLES - 1), false); }
      at = has
    }
    assert.ok(took.length >= 6 && took.length <= 7, `${took}`)
    // (The first after joining is not counted.)
    took.slice(2).forEach((t, i) => assert.ok(t - took[i + 1] >= TRAVEL_EVERY, `${took}`))
  }
  const places = honestPlaces()
  places.heard('ada', { to: [0, 0, 0], now: 0, travel: 1 })
  assert.equal(places.honest('ada', SETTLES - 1), false, 'one who has just come')
  assert.deepEqual(places.heard('ada', { from: [0, 0, 0], to: [90_000, 0, 0], now: 1000, travel: 2 }), [90_000, 0, 0], 'the first arrival was free')
  assert.equal(places.honest('ada', 1000 + SETTLES), true)
  assert.equal(places.honest('someone who is not judged', 0), true)
  // The telling that said so was lost: the next one says it still.
  assert.deepEqual(places.heard('ada', { from: [90_000, 0, 0], to: [0, 0, 0], now: 12_000, travel: 4 }), [0, 0, 0])
})

test('a trip the world knows the reason of is not counted: the first after joining, and the hospital after a fall', () => {
  const AT = [0, 0, 0], HOSPITAL = [40_000, 0, 0]
  const plays = () => { const places = honestPlaces(); let at = AT, n = 1; places.heard('ada', { to: AT, now: 0, travel: n }); return { places, goes: (to, now) => { at = places.heard('ada', { from: at, to, now, travel: ++n }); return at === to } } }
  // Joined, and set down where they left off a little later: both that and a jump of their own at once.
  let p = plays()
  assert.deepEqual([p.goes(HOSPITAL, 9000), p.goes(AT, 9500), p.goes(HOSPITAL, 12_000)], [true, true, false], 'the third is one too many')
  // (Once: joined long ago, one jump is one.)
  p = plays(); for (let t = 100; t <= 60_000; t += 100) p.places.heard('ada', { from: AT, to: AT, now: t, travel: 1 })
  assert.deepEqual([p.goes(HOSPITAL, 60_100), p.goes(AT, 61_000)], [true, false])
  // The hospital, the world told why just after or just before, and straight back to the car.
  for (const after of [true, false]) {
    p = plays(); for (let t = 100; t <= 60_000; t += 100) p.places.heard('ada', { from: AT, to: AT, now: t, travel: 1 })
    if (!after) p.places.excused('ada', 60_050)
    assert.equal(p.goes(HOSPITAL, 60_100), true)
    if (after) p.places.excused('ada', 60_200)
    assert.deepEqual([p.goes(AT, 62_000), p.goes(HOSPITAL, 64_000)], [true, false], 'one of their own, and no more')
    // Said again and again it is no way round it.
    p.places.excused('ada', 64_500); assert.equal(p.goes(HOSPITAL, 64_600), false)
  }
  // After a jump of their own the hospital is not refused either.
  p = plays(); for (let t = 100; t <= 60_000; t += 100) p.places.heard('ada', { from: AT, to: AT, now: t, travel: 1 })
  p.goes(HOSPITAL, 60_100); assert.equal(p.goes(AT, 65_000), false); p.places.excused('ada', 65_050); assert.equal(p.goes(AT, 65_100), true)
})

test('a page set down elsewhere now and then plays on, whatever the line, and so does one from before travel was said', () => {
  const trips = (t) => { const n = Math.floor(t / 12); return [n * 70_000 + AS_IT_IS.pace * (t % 12), 0, n * 900] }
  for (const line of LINES) for (let seed = 1; seed <= 40; seed++) for (const travels of [true, false]) {
    // (Two trips told of within ten seconds of each other, by a line that held the first up, are the second's to wait for.)
    const r = play(trips, 60, line, seed, { travels })
    assert.ok(r.longest <= 1000, `${line.name} line, seed ${seed}: held for ${r.longest} ms`)
    assert.ok(far(r.at, trips(59.9)) < 60, 'the world has them where they are')
  }
})

// (Such a line twice in ten seconds, at a jetpack's full speed, is held until the ten are over: the most anybody can be.)
test('a line that stood still for longer than the bucket holds is forgiven within two seconds', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = play((t) => [780 * t, 0, 0], 30, { name: 'dead', late: 300, stall: 4000, every: 15_000 }, seed)
    assert.ok(r.longest <= 2000, `seed ${seed}: held for ${r.longest} ms`)
  }
})

test('the page says a leap of its own as travel, and asks again once it hears that it is held', async () => {
  const told = []
  let answer = {}
  const via = { you: 'ada', time: () => 0, fetch: async (url, o) => { if (!String(url).endsWith('/here')) return new Promise(() => {}); told.push(JSON.parse(o.body)); return new Response(JSON.stringify(answer), { status: 202 }) } }
  const line = link('/world', via), says = async (at) => { line.here(at, 0); await wait(20); return told.at(-1).travel }
  const first = await says([0, 0, 0])
  assert.equal(await says([5, 0, 0]), first)
  const second = await says([9000, 0, 0])
  assert.notEqual(second, first, 'a leap is said')
  assert.equal(await says([9001, 0, 0]), second)
  answer = { at: [5, 0, 0], held: true }
  assert.equal(await says([9002, 0, 0]), second)
  assert.deepEqual(line.refused, { times: 1, at: [5, 0, 0] })
  answer = {}
  assert.notEqual(await says([9003, 0, 0]), second, 'held, it is said again')
  assert.equal(line.refused.at, null)
})

// ── A real world (serve.mjs) behind a real door (door.mjs), whose peer connection is played by hand (as in newest-pose.mjs). ──
const PRINT = Array.from({ length: 32 }, () => 'AB').join(':')
const SDP = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', `a=fingerprint:sha-256 ${PRINT}`, 'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefgh', ''].join('\r\n')
class Channel extends EventTarget {
  readyState = 'open'; binaryType = ''; bufferedAmount = 0; bufferedAmountLowThreshold = 0; sent = []
  constructor(label) { super(); this.label = label }
  send(m) { this.sent.push(m) } close() {}
  says(data) { this.dispatchEvent(Object.assign(new Event('message'), { data })) }
}
const peers = []
class Peer extends EventTarget {
  sctp = { maxMessageSize: 256 << 10 }; connectionState = 'connected'; iceGatheringState = 'complete'; localDescription = { sdp: SDP }
  constructor() { super(); peers.push(this) }
  async setRemoteDescription() {} async createAnswer() { return {} } async setLocalDescription() {} async getStats() { return new Map() }
  selectedCandidatePair() { return { local: { address: '192.0.2.1' }, remote: { address: '192.0.2.2' } } }
  close() { this.connectionState = 'closed' }
}
mock.module('node-datachannel/polyfill', { namedExports: { RTCPeerConnection: Peer } })
mock.module('node-datachannel', { namedExports: { setSctpSettings() {} } })
globalThis.WebSocket = class { static last; readyState = 1; constructor() { globalThis.WebSocket.last = this; setTimeout(() => this.onopen?.()) } send() {} close() { this.onclose?.() } }
const { door } = await import('../door.mjs')
const { KEPT, rowsOf } = await import('../rules/kept.ts')

test('a real world behind its door holds a stranger where they were, and the door goes by the same place', async (t0) => {
  const folder = mkdtempSync(join(tmpdir(), 'honest-')), ADMIN = 'cedar-kettle-17'
  const world = await serve('/dev/null', ['--world', join(folder, 'world.log')])
  const d = door({ world: world.url, master: world.url, name: 'Fern', pin: 'town', keep: join(folder, 'door.json'), stun: [], admin: ADMIN })
  t0.after(() => { d.close(); world.stop(); rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
  for (let i = 0; !globalThis.WebSocket.last && i < 100; i++) await wait(10)
  await wait(50)
  let offers = 0
  /** Someone let in through the door: what they ask, and what is answered. */
  const joins = async (name) => {
    globalThis.WebSocket.last.onmessage({ data: JSON.stringify({ offer: { n: ++offers, sdp: SDP } }) })
    await wait(50)
    const pc = peers.at(-1), [ctl, up, down] = ['ctl', 'up', 'down'].map((l) => new Channel(l))
    for (const channel of [ctl, up, down]) pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel }))
    for (const channel of [ctl, up, down]) channel.dispatchEvent(new Event('open'))
    const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    ctl.says(JSON.stringify({ hello: { proto: PROTO, pin: 'town', name, key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), sig: sign('sha256', Buffer.from(signed(PRINT)), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') } }))
    await wait(50)
    const welcome = ctl.sent.map((m) => JSON.parse(m).welcome).find(Boolean)
    assert.ok(welcome, `let in: ${ctl.sent}`)
    let n = 0
    const post = async (p, body) => {
      const id = ++n, bytes = Buffer.from(JSON.stringify(body)), from = up.sent.length
      up.says(JSON.stringify({ n: id, m: 'POST', p, k: 1 })); up.says(bytes)
      const said = () => { const i = up.sent.findIndex((m, i) => i >= from && typeof m === 'string' && JSON.parse(m).n === id); if (i < 0) return null; const h = JSON.parse(up.sent[i]); return up.sent.length > i + h.k ? { status: h.s, text: Buffer.concat(up.sent.slice(i + 1, i + 1 + h.k).map((b) => Buffer.from(b))).toString() } : null }
      for (let i = 0; i < 300 && !said(); i++) await wait(10)
      assert.ok(said(), `${p} was answered`)
      return said()
    }
    let seq = Date.now()
    return { you: welcome.you, ctl, post, here: async (at, more = {}) => JSON.parse((await post('/world/here', { by: 'someone else', at, yaw: 0, seq: seq += 100, travel: 1, stranger: false, ...more })).text) }
  }
  /** Where everyone hears that someone is (their feet). */
  const told = new Map(), stands = (who, at) => until(() => told.get(who)?.at[0] === at[0])
  let hears = false
  void (async () => {
    let held = Buffer.alloc(0)
    for await (const part of (await fetch(`${world.url}/world/stream?from=1000000`)).body) {
      hears = true
      held = Buffer.concat([held, part])
      while (held.length >= 12 && held.length >= 12 + held.readUInt32LE(8)) { const size = held.readUInt32LE(8); if (held.readUInt32LE(0) === 5) { const who = JSON.parse(held.subarray(12, 12 + size)); told.set(who.by, who) } held = held.subarray(12 + size) }
    }
  })().catch(() => {})
  await until(() => hears)
  const HOME = [700, 400, 4040], AWAY = [2900, 400, 4040]
  /** A crate made at someone's feet, or where they say they are. */
  const crate = (id, [x, , z]) => ({ edit: [1, 1, x, x + 2, 400, z, 8], release: [x, 402, z], thing: { id, name: 'a crate', wish: '', at: [x + 1, 400, z], size: [2, 1, 1], facing: 'south' }, wait: true })

  const eve = await joins('Eve')
  assert.deepEqual(await eve.here(HOME), {})
  await stands(eve.you, HOME)
  assert.equal(told.get(eve.you)?.at[0], HOME[0])
  const held = await eve.here(AWAY)
  await wait(200)
  assert.equal(told.get(eve.you).at[0], HOME[0], 'everyone has her where she was')
  assert.equal(held.held, true, `her page is told: ${JSON.stringify(held)}`)
  assert.ok(far(held.at, HOME) < 1, `and where: ${held.at}`)
  const there = await eve.post('/world/ask', crate('eve-far', AWAY)), at = await eve.post('/world/ask', crate('eve-near', HOME))
  assert.equal(there.status, 403, `she makes nothing where she says she is: ${there.status} ${there.text}`)
  assert.match(there.text, /beyond your reach|of where you are/)
  assert.notEqual(at.status, 403, `and does where she is: ${at.status} ${at.text}`)
  // Said as travel it is taken, once and the first after she joined: what she makes is made there, and the next is refused.
  assert.deepEqual(await eve.here(AWAY, { travel: 2 }), {})
  await stands(eve.you, AWAY)
  assert.equal(told.get(eve.you).at[0], AWAY[0])
  assert.notEqual((await eve.post('/world/ask', crate('eve-there', AWAY))).status, 403)
  assert.deepEqual(await eve.here(HOME, { travel: 3 }), {})
  assert.equal((await eve.here(AWAY, { travel: 4 })).held, true)

  // A page from before travel was said: its far jumps are taken for it.
  const old = await joins('Old')
  await old.here(HOME, { travel: undefined })
  assert.deepEqual(await old.here(AWAY, { travel: undefined }), {})
  assert.deepEqual(await old.here(HOME, { travel: undefined }), {})
  assert.equal((await old.here(AWAY, { travel: undefined })).held, true)

  // An admin is anywhere they say, and a page at home (no door) is too.
  const ada = await joins('Ada')
  const words = ada.ctl.sent.length
  ada.ctl.says(JSON.stringify({ n: 1, admin: ADMIN }))
  await until(() => ada.ctl.sent.length > words)
  for (const place of [HOME, AWAY, HOME, AWAY]) assert.deepEqual(await ada.here(place), {})
  await stands(ada.you, AWAY)
  assert.equal(told.get(ada.you).at[0], AWAY[0])
  for (const [i, place] of [HOME, AWAY, HOME].entries()) assert.equal((await fetch(`${world.url}/world/here`, { method: 'POST', body: JSON.stringify({ by: 'home', name: 'Home', at: place, yaw: 0, seq: 1000 + i }) })).status, 202)
  await stands('home', HOME)
  assert.equal(told.get('home').at[0], HOME[0])

  // Leave Ada's connection open, but stop reporting her position. Bram should get the wheel
  // as soon as the world releases it, before the door times out the connection itself.
  const bram = await joins('Bram'), id = 'valet-silent01'
  const [y] = (await (await fetch(world.url + '/world/tops?x0=790&x1=791&z0=4072&z1=4073&y=400')).json()).high
  const left = [790, y + 10, 4052], right = [790, y + 10, 4092]
  await ada.here(left); await bram.here(right)
  const car = KEPT.car(0), { name, size, scheme, motor, seats } = car
  const came = await ada.post('/world/valet', { id, name, size, cells: rowsOf(car, [0, 0, 0]), controls: { scheme, motor, seats, size }, spots: [[790, y, 4072, 0]] })
  assert.equal(came.status, 202, came.text)
  const take = (who, seat = 'driver') => who.post('/world/drive', { id, on: true, seat })
  assert.equal((await take(ada)).status, 202)
  assert.equal((await take(bram, 'front')).status, 202)
  for (let i = 0; i < 6; i++) { await wait(1000); await bram.here(right) }
  assert.ok(told.get(ada.you)?.gone)
  const took = await take(bram)
  assert.equal(took.status, 202, took.text)
  await ada.here(left); await wait(200)
  assert.equal(told.get(ada.you)?.lostRide, id)
  assert.equal((await ada.post('/world/drive', { id, go: 1 })).status, 409)
  assert.equal((await bram.post('/world/drive', { id, go: 1 })).status, 202)

  // To the wheel, from far off by the map. After two jumps of her own within ten seconds the world has her there not yet.
  assert.equal((await bram.post('/world/drive', { id, on: false })).status, 202)
  const FAR = [left[0] + 4000, 400, left[2]], fay = await joins('Fay'), cyd = await joins('Cyd')
  assert.deepEqual([await fay.here(FAR), await fay.here(left, { travel: 2 }), await fay.here(FAR, { travel: 3 })], [{}, {}, {}])
  assert.equal((await fay.here(left, { travel: 4 })).held, true)
  const no = await take(fay)
  assert.equal(no.status, 409); assert.match(no.text, /too far/)
  // Down, set down at the hospital, and back to the car by the map: that one jump was hers, and the wheel is.
  await cyd.here(left); assert.deepEqual(await cyd.here(FAR, { travel: 2 }), {})
  await cyd.here(FAR, { travel: 2, act: { f: 16 } }); await wait(400)
  assert.deepEqual(await cyd.here([FAR[0] + 9000, 400, FAR[2]], { travel: 3 }), {})
  const back = await cyd.post('/world/passive', { back: true }); assert.equal(back.status, 200, back.text)
  assert.deepEqual(await cyd.here(left, { travel: 4 }), {})
  const wheel = await take(cyd); assert.equal(wheel.status, 202, wheel.text)
})
