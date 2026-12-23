// A game that a player's page hosts, through the release master (--page-origin): two scripted peers on real WebRTC
// (node-datachannel), one that hosts and one that has only the words. Then what one such game takes of memory.
//
// Usage (from the repo root, with engine/node_modules in place):
//   node services/master/test/page-host.mjs [games=1000]
// It fails unless: a master without the flag has no such address; another site's page is refused; the game is in no
// list; the friend gets in by the words and the two talk; a host whose line was cut comes back with the same words;
// wrong words stop the guesser and nobody else; and the master wrote down neither the words nor anyone's address.
// Ports: 5990 the master (tcp), 5993-5999 the host's ICE (udp).
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clientConnect, clientOffer, hostAnswer } from './lib/rtc-load.mjs'

const master = join(dirname(fileURLToPath(import.meta.url)), '..')
const need = createRequire(join(master, '..', '..', 'engine', 'package.json'))
const { RTCPeerConnection } = await import(pathToFileURL(need.resolve('node-datachannel/polyfill')).href)
const GAMES = Number(process.argv[2] ?? 1000), AT = '127.0.0.1:5990', SITE = 'https://game.example'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }

if (spawnSync('cargo', ['build', '--release', '--quiet', '--locked'], { cwd: master, stdio: 'inherit' }).status !== 0) process.exit(1)
let running = null
process.on('exit', () => running?.kill('SIGKILL'))
/** The master with these flags, behind a proxy that names callers as the play server's does. */
async function up(...flags) {
  const p = running = spawn(join(master, 'target', 'release', 'village-master'), ['--listen', AT, '--behind-proxy', 'x-real-ip', ...flags], { stdio: ['ignore', 'pipe', 'pipe'] })
  const said = []
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => said.push(String(d)))
  for (let i = 0; ; i++) { try { await ask('192.0.2.9', '/ice'); break } catch { if (i > 50) throw new Error('no master'); await sleep(100) } }
  return { p, said: () => said.join(''), down: async () => { const gone = new Promise((r) => p.once('exit', r)); p.kill('SIGINT'); await gone } }
}
/** A request as `ip`: its status and its JSON. */
async function ask(ip, path, body) {
  const r = await fetch(`http://${AT}${path}`, { headers: { 'x-real-ip': ip }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) })
  return [r.status, await r.json()]
}
/** A page's line to the master, up to its welcome; null where it is refused. */
const line = (ip, key, { origin = SITE, offered } = {}) => new Promise((done) => {
  const ws = new WebSocket(`ws://${AT}/host/page`, { headers: { origin, 'x-real-ip': ip } })
  ws.onopen = () => ws.send(JSON.stringify({ hello: { proto: 1, name: "A friend's city", pin: 'town', most: 8, listed: true, key } }))
  ws.onerror = ws.onclose = () => done(null)
  ws.onmessage = async (e) => {
    const m = JSON.parse(e.data)
    if (m.welcome) done({ ws, ...m.welcome })
    if (m.offer) ws.send(JSON.stringify({ answer: { n: m.offer.n, sdp: await offered(m.offer.sdp) } }))
  }
})
const newKey = () => randomBytes(32).toString('hex')

const [HOST, FRIEND, GUESSER] = ['198.51.100.7', '198.51.100.8', '198.51.100.9']
const off = await up()
check(await line(HOST, newKey()) === null && (await ask(HOST, '/host/page'))[0] === 404, 'without --page-origin no page can host')
await off.down()

const on = await up('--page-origin', SITE, '--page-ice', 'stun:192.0.2.1:3478')
const began = on.said().length
check(await line(HOST, newKey(), { origin: 'https://other.example' }) === null, "another site's page cannot host")
const stun = async (path) => (await ask(HOST, path))[1].iceServers.flatMap((s) => s.urls)
check((await stun('/ice?host=page'))[0] === 'stun:192.0.2.1:3478' && (await stun('/ice')).length === 0, 'a page is given the STUN server for pages, and a server asks as before')
const key = newKey()
const offered = async (sdp) => (await hostAnswer(RTCPeerConnection, { type: 'offer', sdp }, { iceServers: [], portRangeBegin: 5993, portRangeEnd: 5999 })).answer.sdp
let host = await line(HOST, key, { offered })
const words = host.phrase
check(words.split('-').length === 5 && !host.code, 'a page of the site hosts, and is given five words and no code')
check((await ask(FRIEND, '/lobbies'))[1].lobbies.length === 0 && (await ask(FRIEND, '/'))[1].lobbies === 0 && (await ask(FRIEND, `/lobbies/${host.id}`))[0] === 404, 'its game is in no list and no count')

/** The friend, who has the words: an offer through the master, then a word over the channel and its answer. */
async function join1() {
  const c = await clientOffer(RTCPeerConnection, { iceServers: [] }), t = performance.now()
  const [status, said] = await ask(FRIEND, `/lobbies/${words}/join`, { sdp: c.offer.sdp })
  if (status !== 200) return { status }
  const { open } = await clientConnect(c, { type: 'answer', sdp: said.sdp }, 10_000), ms = Math.round(performance.now() - t)
  const heard = open && await new Promise((r) => { c.ch.ctl.onmessage = (e) => r(JSON.parse(e.data).t); c.ch.ctl.send(JSON.stringify({ t: 'req', id: 1, body: 'hi' })); setTimeout(() => r(null), 5000) })
  c.pc.close()
  return { status, open, heard, ms }
}
const first = await join1()
check(first.open && first.heard === 'rep', `the friend is in by the words, and the two talk (${first.ms} ms from the offer)`)

host.ws.onclose = null
host.ws.close()
await sleep(100)
check((await ask(FRIEND, `/lobbies/${words}`))[0] === 404, 'its line cut, the game is gone')
host = await line(HOST, key, { offered })
check(host.phrase === words && (await join1()).heard === 'rep', 'back with its key, it has the same words, and the friend gets in again')

const guess = () => ask(GUESSER, '/lobbies/able-badger-comet-able-badger')
const guesses = []
for (let i = 0; i < 12; i++) guesses.push((await guess())[0])
check(guesses.filter((s) => s === 404).length === 10 && guesses.at(-1) === 429, 'ten wrong guesses are answered in a minute and no more')
check((await ask(GUESSER, `/lobbies/${words}`))[0] === 429 && (await ask(FRIEND, `/lobbies/${words}`))[0] === 200, 'the guesser is not told a right one either, and everyone else is')
const log = on.said().slice(began)
check(![words, key, host.id, HOST, FRIEND, GUESSER].some((s) => log.includes(s)), 'the master wrote down no words, key, game or address')
host.ws.close()
await on.down()

// ── Memory: idle games, each on its own line and from an address of its own ──
const many = await up('--page-origin', SITE, '--max-page-games', String(GAMES))
const kb = () => Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${many.p.pid}/status`, 'utf8'))[1])
const threads = () => Number(/^Threads:\s+(\d+)/m.exec(readFileSync(`/proc/${many.p.pid}/status`, 'utf8'))[1])
const before = kb(), held = []
while (held.length < GAMES) held.push(...await Promise.all(Array.from({ length: Math.min(50, GAMES - held.length) }, (_, i) => line(`10.0.${(held.length + i) >> 8}.${(held.length + i) & 255}`, newKey()))))
check(held.every(Boolean), `${GAMES} games are up at once, on ${threads()} thread(s)`)
for (const h of held) h?.ws.send('{"now":{"players":2}}')
await sleep(500)
const after = kb()
console.log(`  memory: ${before} KB idle, ${after} KB with ${GAMES} games: ${((after - before) / GAMES).toFixed(1)} KB each`)
console.log(failed ? `FAIL: ${failed}` : 'PASS')
process.exit(failed ? 1 : 0)
