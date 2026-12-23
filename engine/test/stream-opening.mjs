// A world's stream opens whole, or says why it did not (#2387). Through a door the word that a stream is open, its
// bytes and its end come over three channels, and nothing orders one against another: at 150 ms seven joins in eight
// had their first bytes before that word, lost them, and stood in a world that never went live. The page's own door
// (door.ts `admitted`) and line (link.ts), with a host played by hand on channels that are plain event targets.
//
//   node --test test/stream-opening.mjs
import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { admitted } from '../page/door.ts'
import { ECHO, GROUND, HERE, LOG, NOW, STATE } from '../page/frames.ts'
import { FRAME_MOST, link } from '../page/link.ts'
import { CHUNK } from '../page/wire.ts'

const json = (v) => Buffer.from(JSON.stringify(v))
const frame = (kind, n, body = Buffer.alloc(0)) => Buffer.concat([Buffer.from(Uint32Array.of(kind, n, body.length).buffer), body])
const ground = frame(GROUND, 0, json({ release: null })), now = (n) => frame(NOW, n, Buffer.from(Float64Array.of(Date.now()).buffer))
const echo = (n, x = n) => frame(ECHO, n, json({ by: 'ada', blast: [x, 0, 0] }))
const words = (n, count = 4) => frame(LOG, n, Buffer.from(Uint32Array.from({ length: 4 + count }, (_, i) => (i < 4 ? 0 : i)).buffer))
const arrive = (n) => frame(ECHO, n, json({ by: 'the world', realm: { arrive: { at: [1, 2, 3], yaw: 0 } } }))
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)) }

/** A door with nobody behind it but the test: `up`, `down` and `ctl` say what a host would, `sent` is what the page asked. */
const doors = []
function hosted() {
  class Channel extends EventTarget { readyState = 'open'; sent = []; send(m) { this.sent.push(m) } }
  const ch = { ctl: new Channel(), down: new Channel(), up: new Channel() }
  const pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 256 << 10 }, connectionState: 'connected', close() {} })
  const door = admitted(pc, ch, { you: 'ada', name: 'Ada' }, null), says = (c, data) => c.dispatchEvent(Object.assign(new Event('message'), { data }))
  const h = {
    door, why: null,
    up: (m) => says(ch.up, JSON.stringify(m)),
    part: (b) => says(ch.up, new Uint8Array(b).buffer),
    ctl: (m) => says(ch.ctl, JSON.stringify(m)),
    down: (k, b) => says(ch.down, new Uint8Array(Buffer.concat([Buffer.from(Uint32Array.of(k).buffer), b])).buffer),
    hungUp: () => ch.ctl.sent.map((m) => JSON.parse(m)).filter((m) => m.unstream !== undefined).map((m) => m.unstream),
  }
  door.ongone = (why) => { h.why = why }
  doors.push(door)
  return h
}
/** As the door sends a stream: each frame a message, one longer than a piece in pieces (door.mjs `flush`). */
const pieces = (frames) => frames.flatMap((f) => Array.from({ length: Math.ceil(f.length / (CHUNK - 4)) }, (_, i) => f.subarray(i * (CHUNK - 4), (i + 1) * (CHUNK - 4))))
/** A page's line, and what it was told. */
function line(via = null) {
  const l = link('/world', via), told = { errors: [], blasts: [], words: [] }
  l.onerror = (e) => told.errors.push(e.message)
  l.onecho = (e) => { if (e.blast) told.blasts.push(e.blast[0]) }
  l.onmessage = (e) => told.words.push(e.data.words)
  return { l, told }
}
afterEach(() => { mock.timers.reset(); for (const d of doors.splice(0)) d.lost('the check is over') })

const OPEN = { n: 0, s: 200, stream: true }
const history = () => [ground, words(0, 50_000), echo(1), words(2), echo(3), arrive(4), now(4)]
const orders = {
  'the word first': (all) => ['open', ...all],
  'the bytes first': (all) => [...all, 'open'],
  'the word among the bytes': (all) => [...all.slice(0, 3), 'open', ...all.slice(3)],
}
for (const [name, order] of Object.entries(orders)) test(`a join goes live with all that was done: ${name}`, async () => {
  const h = hosted(), { l, told } = line(h.door), all = pieces(history())
  assert.ok(all.length > history().length + 2, 'the first of the history comes in several pieces')
  await settle()
  for (const m of order(all)) { if (m === 'open') h.up(OPEN); else h.down(0, m); await settle() }
  h.down(0, echo(4)); await settle()
  assert.equal(l.live, true, 'live')
  assert.deepEqual(told.errors, [])
  assert.deepEqual(told.blasts, [1, 3, 4], 'each thing done, once and in order')
  assert.deepEqual(told.words.map((w) => w.length), [50_000, 4])
  assert.ok(told.words[0].every((w, i) => w === i + 4), 'the long one is put together as it was')
  assert.deepEqual(l.realm.arrive?.at, [1, 2, 3])
})

test('an end that comes before the word is told after the bytes that came', async () => {
  const h = hosted(), asked = h.door.fetch('/world/stream'); await settle()
  h.down(0, Buffer.from('ab')); h.ctl({ end: { n: 0, why: 'the world hung up' } }); h.down(0, Buffer.from('cd')); h.up(OPEN)
  const reader = (await asked).body.getReader(), read = async () => Buffer.from((await reader.read()).value).toString()
  assert.equal(await read() + await read(), 'abcd')
  await assert.rejects(reader.read(), /the world hung up/)
  const j = hosted(), { l, told } = line(j.door); await settle()
  j.down(0, ground); j.ctl({ end: { n: 0, why: 'the world hung up' } }); j.up(OPEN); await settle()
  assert.equal(l.live, false)
  assert.match(told.errors.join(), /the world hung up/)
  assert.match(j.why, /the world hung up/)
})

test('too much before the word fails that stream with a reason, and nothing else', async () => {
  const h = hosted(), asked = h.door.fetch('/world/stream'), other = h.door.fetch('/world/things'); await settle()
  const failed = assert.rejects(asked, /too much of the world came before/)
  for (let sent = 0; sent <= FRAME_MOST; sent += CHUNK) h.down(0, Buffer.alloc(CHUNK - 4))
  await failed
  h.up(OPEN)
  assert.deepEqual(h.hungUp(), [0], 'the host is told to stop when it opens after all')
  h.up({ n: 1, s: 200, t: 'application/json', k: 1 }); h.part(Buffer.from('[]'))
  assert.deepEqual(await (await other).json(), [])
  // Many tiny pieces are held to it too, and a line on a world says so aloud.
  const j = hosted(), { told } = line(j.door); await settle()
  let n = 0
  for (; n < FRAME_MOST / 128 && !told.errors.length; n++) { j.down(0, Buffer.alloc(1)); if (n % 50_000 === 0) await settle() }
  await settle()
  assert.match(told.errors.join(), /too much of the world came before/)
  assert.match(j.why, /too much of the world came before/)
})

test('bytes for a request nobody made, refused, given up on or over are nothing', async () => {
  const h = hosted()
  h.down(0, Buffer.from('early')); h.ctl({ end: { n: 0, why: 'no' } }) // nobody has asked yet
  const first = h.door.fetch('/world/stream'); await settle()
  h.down(0, Buffer.from('ok')); h.up(OPEN)
  const reader = (await first).body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'ok')
  await reader.cancel(); h.down(0, Buffer.from('late'))
  // Refused: the reply is the refusal, with nothing of what came before it.
  const second = h.door.fetch('/world/stream'); await settle()
  h.down(1, Buffer.from('x')); h.up({ n: 1, s: 429, t: 'text/plain', k: 1 }); h.down(1, Buffer.from('y')); h.part(Buffer.from('one stream at a time'))
  const r = await second
  assert.equal(r.status, 429); assert.equal(await r.text(), 'one stream at a time')
  // Given up on before the word: it is hung up on when it opens.
  const stop = new AbortController(), third = h.door.fetch('/world/stream', { signal: stop.signal }); await settle()
  h.down(2, Buffer.from('x')); stop.abort()
  await assert.rejects(third, { name: 'AbortError' })
  h.down(2, Buffer.from('y')); h.up({ n: 2, s: 200, stream: true })
  assert.deepEqual(h.hungUp(), [0, 2])
  // The line itself ends.
  const fourth = h.door.fetch('/world/stream'); await settle()
  h.down(3, Buffer.from('x')); const failed = assert.rejects(fourth, /broke/); h.door.lost('over'); await failed
  assert.equal(h.why, 'The world\'s stream broke: over')
})

/** What a page says of a stream of these frames, from the world's own server (no door) and through one. */
async function said(frames) {
  const kept = globalThis.fetch
  globalThis.fetch = async () => new Response(new ReadableStream({ start: (c) => { for (const f of frames) c.enqueue(new Uint8Array(f)) } }))
  let plain
  try { plain = line(); await settle() } finally { globalThis.fetch = kept }
  const h = hosted(), far = line(h.door); await settle()
  h.up(OPEN); for (const f of frames) h.down(0, f)
  await settle()
  assert.deepEqual(plain.told.errors, far.told.errors, 'the same with a door and without')
  assert.equal(h.why !== null, far.told.errors.length > 0, 'a door that lost its stream is closed')
  return { live: far.l.live, plain: plain.l.live, error: far.told.errors.join() }
}
const broken = {
  'a part of the history': [[ground, words(0), echo(2), now(3)], /1 was due, and 2 came/],
  'the last of the history': [[ground, words(0), now(2)], /1 came of 2/],
  'the last of the history, before where to arrive': [[ground, words(0), arrive(2), now(2)], /1 was due, and 2 came/],
  'what it stands on': [[words(0), now(1)], /the start of the world did not come/],
  'everything before "now"': [[now(0)], /the start of the world did not come/],
  '"now" itself': [[ground, words(0), frame(STATE, 0, Buffer.alloc(16))], /went on before all that was done here had come/],
}
for (const [what, [frames, why]] of Object.entries(broken)) test(`a stream without ${what} ends with a reason`, async () => {
  const s = await said(frames)
  assert.match(s.error, why)
  assert.equal(s.live, false); assert.equal(s.plain, false)
})
test('once live: a second "now" or a skipped number ends it, a compacted world does not', async () => {
  assert.match((await said([ground, now(0), now(0)])).error, /said twice/)
  const cut = await said([ground, words(0), now(1), echo(2)])
  assert.match(cut.error, /1 was due, and 2 came/)
  assert.deepEqual([cut.live, cut.plain], [false, false], 'and whoever asks is told that it is over')
  assert.deepEqual(await said([ground, now(0)]), { live: true, plain: true, error: '' }, 'an empty world')
  assert.deepEqual(await said([ground, arrive(0), now(0), echo(0), frame(HERE, 0, json({ by: 'bo', at: [0, 0, 0], yaw: 0 })), words(1)]), { live: true, plain: true, error: '' }, 'an empty world that says where to arrive')
  assert.deepEqual(await said([ground, words(0), words(1), echo(2), now(3), echo(3), words(2), echo(3)]), { live: true, plain: true, error: '' }, 'a world whose file was compacted counts on from where it is')
})

test('a history that stops coming ends; a slow one gets in however long it takes', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'] })
  const h = hosted(), { l, told } = line(h.door); await settle()
  // The host goes on answering pings all the while: only the stream itself can tell.
  const wait = async (s) => { for (let i = 0; i < s; i++) { h.ctl({ pong: 1 }); mock.timers.tick(1000); await settle() } }
  h.up(OPEN); await settle()
  const long = Buffer.concat([ground, words(0, 2000)]), step = 400
  for (let i = 0; i < long.length; i += step) { h.down(0, long.subarray(i, i + step)); await settle(); await wait(25) }
  assert.deepEqual(told.errors, [], `${Math.ceil(long.length / step) * 25} s of a slow line`)
  assert.equal(told.words.length, 1)
  await wait(10)
  assert.match(told.errors.join(), /the world stopped coming: nothing for 30 s/)
  assert.match(h.why, /the world stopped coming/)
  assert.equal(l.live, false)
  // Once all has come, a world where nothing happens is only quiet.
  const j = hosted(), quiet = line(j.door); await settle()
  j.up(OPEN); j.down(0, Buffer.concat([ground, now(0)])); await settle()
  for (let i = 0; i < 120; i++) { j.ctl({ pong: 1 }); mock.timers.tick(1000); await settle() }
  assert.equal(quiet.l.live, true); assert.deepEqual(quiet.told.errors, [])
})
