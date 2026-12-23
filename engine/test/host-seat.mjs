// The seat of whoever hosts a city from their own page (#2447): the door runs beside that page (door.mjs `sit`), asks the
// world by a call (`fetch`) and has signatures checked by the browser, which answers later (`signedBy`). The host comes in
// as a visitor does, by a signed hello, and is held to all a visitor is: only an address they have none of. A visitor's
// own hello is no easier to pass for it. The lines are played by hand (as in newest-pose.mjs). No network.
//
//   node --test --test-force-exit --experimental-test-module-mocks test/host-seat.mjs            needs no core
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { PROTO, signed } from '../page/wire.ts'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const print = (hex) => Array.from({ length: 32 }, () => hex).join(':'), PRINT = print('AB'), OWN = print('CD')
const SDP = ['v=0', 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', `a=fingerprint:sha-256 ${PRINT}`, 'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefgh', ''].join('\r\n')
class Channel extends EventTarget {
  readyState = 'open'; bufferedAmount = 0; bufferedAmountLowThreshold = 0; sent = []
  constructor(label) { super(); this.label = label }
  send(m) { this.sent.push(m) } close() {}
  says(data) { this.dispatchEvent(Object.assign(new Event('message'), { data })) }
}
/** What the door sees of a line; the host's own has no more than this. */
class Beside extends EventTarget { sctp = { maxMessageSize: 256 << 10 }; connectionState = 'connected'; close() { this.connectionState = 'closed' } }
const peers = []
let address = '192.0.2.2'
class Peer extends Beside {
  iceGatheringState = 'complete'; localDescription = { sdp: SDP }
  constructor() { super(); peers.push(this) }
  async setRemoteDescription() {} async createAnswer() { return {} } async setLocalDescription() {} async getStats() { return new Map() }
  selectedCandidatePair() { return address && { local: { address: '192.0.2.1' }, remote: { address } } }
}
mock.module('node-datachannel/polyfill', { namedExports: { RTCPeerConnection: Peer } })
mock.module('node-datachannel', { namedExports: { setSctpSettings() {} } })
globalThis.WebSocket = class { static last; readyState = 1; constructor() { globalThis.WebSocket.last = this; setTimeout(() => this.onopen?.()) } send() {} close() { this.onclose?.() } }
const wire = []
globalThis.fetch = async (url) => { wire.push(String(url)); return new Response('{}') }
const { door } = await import('../door.mjs')
const { createWorldRoutes } = await import('../serve/world-routes.mjs')

/** A signature checked as a page checks it. */
const byBrowser = async (bytes, key, sig) => crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await crypto.subtle.importKey('spki', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']), sig, bytes)

/** A door beside a page: `hosts` seats that page, `visits` is somebody from outside; both say hello as `more` has it. */
async function opened(t0, o = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'host-seat-')), asked = []
  wire.length = 0; address = '192.0.2.2'
  const d = door({ world: 'http://world', master: 'http://master', name: 'Fern', pin: 'town', keep: join(folder, 'door.json'), stun: [], signedBy: byBrowser,
    fetch: async (url, how = {}) => { asked.push([url, how.body && JSON.parse(how.body)]); return new Response(JSON.stringify({ ok: true })) }, ...o })
  t0.after(() => { d.close(); rmSync(folder, { recursive: true, force: true }) })
  await wait(50)
  const hello = async (pc, signs, name, more) => {
    const [ctl, up, down] = ['ctl', 'up', 'down'].map((l) => new Channel(l)), keys = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    for (const channel of [ctl, up, down]) pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel }))
    for (const channel of [ctl, up, down]) channel.dispatchEvent(new Event('open'))
    ctl.says(JSON.stringify({ hello: { proto: PROTO, pin: 'town', name, key: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), sig: sign('sha256', Buffer.from(signed(signs)), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64'), ...more } }))
    const said = (what) => ctl.sent.map((m) => JSON.parse(m)[what]).find(Boolean)
    for (let i = 0; i < 100 && !said('welcome') && !said('refuse'); i++) await wait(10)
    let n = 0
    const post = async (p, body) => {
      const id = ++n, answer = () => up.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m)).find((m) => m.n === id)
      up.says(JSON.stringify({ n: id, m: 'POST', p, k: 1 })); up.says(Buffer.from(JSON.stringify(body)))
      for (let i = 0; i < 100 && !answer(); i++) await wait(5)
      return answer()?.s
    }
    const ask = async (m) => { const id = ++n; ctl.says(JSON.stringify({ n: id, ...m })); await wait(20); return ctl.sent.map((x) => JSON.parse(x)).find((x) => x.n === id) }
    return { welcome: said('welcome'), why: said('refuse')?.why, post, ask }
  }
  return { d, asked,
    hosts: (more = {}, signs = OWN) => { const pc = new Beside(); d.sit(pc, OWN); return hello(pc, signs, 'Ada', more) },
    visits: async (more = {}, signs = PRINT) => { globalThis.WebSocket.last.onmessage({ data: JSON.stringify({ offer: { n: peers.length + 1, sdp: SDP } }) }); await wait(50); return hello(peers.at(-1), signs, 'Bram', more) } }
}

test('the host comes in by a signed hello, and what they ask reaches the world by the call', async (t0) => {
  const { d, asked, hosts, visits } = await opened(t0), ada = await hosts()
  assert.ok(ada.welcome, `let in: ${ada.why}`)
  assert.equal(d.people(), 1)
  assert.equal(await ada.post('/world/here', { by: 'someone else', at: [1, 2, 3], yaw: 0, seq: 1, travel: 1, stranger: false }), 200)
  const [url, body] = asked.at(-1)
  assert.equal(url, 'http://world/world/here')
  assert.deepEqual([body.by, body.stranger], [ada.welcome.you, true], 'as who they are, and as anybody else')
  const bram = await visits()
  assert.ok(bram.welcome, `and so does a visitor: ${bram.why}`)
  assert.notEqual(bram.welcome.you, ada.welcome.you)
  assert.deepEqual(wire.filter((u) => u.startsWith('http://world')), [], 'nothing was asked over the wire')
})

test('the host is held to what a visitor is', async (t0) => {
  const { hosts, visits } = await opened(t0, { most: 1 }), ada = await hosts()
  assert.match((await ada.ask({ lobby: { op: 'who' } })).why, /only an admin may/)
  assert.equal(await ada.post('/world/mends', { on: false }), 404, 'no way to what is for this machine alone')
  const many = await Promise.all(Array.from({ length: 40 }, (_, i) => ada.post('/world/here', { at: [1, 2, 3], yaw: 0, seq: i + 2, travel: 1 })))
  assert.ok(many.includes(429), `and no more asks a second than anybody: ${many}`)
  assert.match((await visits()).why, /full/, 'they take one of its places')
})

test('no hello passes that would not from outside', async (t0) => {
  const { hosts } = await opened(t0, { password: 'cedar-kettle' })
  assert.match((await hosts({}, PRINT)).why, /signed by the page's own key/, 'signed for another line')
  assert.match((await hosts({ sig: 'AAAA' })).why, /signed by the page's own key/)
  assert.match((await hosts({ pin: 'elsewhere' })).why, /made for another world/)
  assert.match((await hosts({ proto: 1 })).why, /./)
  assert.match((await hosts()).why, /asks for a password/)
  assert.ok((await hosts({ password: 'cedar-kettle' })).welcome)
})

test('only a plain yes is a signature, however late', async (t0) => {
  for (const [signedBy, passes] of [[async () => { await wait(100); return true }, true], [async () => 'yes', false], [async () => { throw new Error('no such key') }, false], [() => { throw new Error('at once') }, false], [async () => false, false]]) {
    const { hosts, visits } = await opened(t0, { signedBy })
    for (const who of [await hosts(), await visits()]) assert.equal(!!who.welcome, passes, `${signedBy}: ${who.why}`)
  }
})

test('a visitor without an address is still refused, and Node checks what no page does', async (t0) => {
  const { visits, hosts } = await opened(t0, { signedBy: undefined })
  assert.ok((await visits()).welcome)
  assert.match((await visits({}, OWN)).why, /signed by the page's own key/)
  assert.ok((await hosts()).welcome)
  address = null
  assert.match((await visits()).why, /address is not ready/)
})

test('what is for the server\'s own machine alone is answered where that is said, and nowhere else', async () => {
  for (const [isLoopbackReq, answers] of [[undefined, false], [() => false, false], [() => 'yes', false], [async () => true, false], [() => true, true]]) for (const method of ['GET', 'POST']) {
    const got = [], routes = createWorldRoutes({ send: (_, status) => got.push(status), awake: async () => ({ mends: async () => got.push('mends') }), isLoopbackReq })
    await routes({}, '/world/mends', { method }, {}, new URL('http://world/world/mends'))
    assert.deepEqual(got, [answers ? 'mends' : 403], `${method}, ${isLoopbackReq}`)
  }
})
