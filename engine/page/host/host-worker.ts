// @ts-nocheck
// SPIKE (#2447, hosting): a dedicated server in a Worker of the host's own page. server.mjs and serve.mjs in small: the
// same world host (serve/world-host.mjs) with the world in a Worker of its own (world-worker.ts), the same door
// (door.mjs) to the same master, and calls in place of HTTP between them.
import { Buffer, createHash, existsSync, fsCost, keepFiles, readFileSync, renameSync, writeFileSync } from './node.ts'
import { createWorldHost } from '../../serve/world-host.mjs'
import { ECHO, PLUGGED, frame } from '../../serve/protocol.mjs'
import { door } from '../../door.mjs'
import { PortChannel } from './line.ts'
import { heardOfPeer, useBroker } from './peer.ts'

const JSON_TYPE = 'application/json; charset=utf-8'
const send = (res, code, body, type = 'text/plain; charset=utf-8') => { res.writeHead(code, { 'Content-Type': type }); res.end(body) }

/** What the world host writes an answer to, as node:http's: here it becomes a Response. */
class Res {
  status = 200; headers = {}; writableLength = 0; destroyed = false
  #on = { close: [], drain: [], error: [] }; #waits = []; #into = null; #done
  constructor(done, signal) { this.#done = done; signal?.addEventListener('abort', () => this.destroy(signal.reason)) }
  on(what, f) { this.#on[what]?.push(f); return this }
  #say(what) { for (const f of this.#on[what]) f() }
  writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); return this }
  setHeader(k, v) { this.headers[k] = v }
  #hand() { for (const b of this.#waits.splice(0)) this.#into.enqueue(b); this.writableLength = 0; this.#say('drain') }
  #open() {
    if (this.#into) return
    this.#done(new Response(new ReadableStream({
      start: (c) => { this.#into = c },
      pull: () => { if (this.#waits.length) return this.#hand(); return new Promise((r) => { this.more = r }) },
      cancel: () => this.destroy(),
    }, { highWaterMark: 0 }), { status: this.status, headers: this.headers }))
  }
  write(b) {
    if (this.destroyed) return false
    this.#open()
    this.#waits.push(b); this.writableLength += b.length
    if (this.more) { const r = this.more; this.more = null; this.#hand(); r() }
    return this.writableLength < 65536
  }
  end(b) {
    if (this.destroyed) return
    if (!this.#into) { this.destroyed = true; return this.#done(new Response(b ?? null, { status: this.status, headers: this.headers })) }
    if (b) this.write(b)
    this.#hand(); this.destroyed = true; this.more?.()
    try { this.#into.close() } catch { /* closed */ }
    this.#say('close')
  }
  destroy(why) { if (this.destroyed) return; this.destroyed = true; try { this.#into?.error(why ?? new Error('hung up')) } catch { /* closed */ } this.more?.(); this.#say('close') }
}

/** serve.mjs's routes for a world, as a fetch. */
const router = (world) => (address, init = {}) => new Promise((done, no) => {
  const url = new URL(address), route = url.pathname, method = init.method ?? 'GET', res = new Res(done, init.signal)
  init.signal?.addEventListener('abort', () => no(init.signal.reason))
  const said = init.body === undefined ? null : Buffer.from(init.body)
  const req = { method, headers: { 'content-length': String(said?.length ?? 0) }, async *[Symbol.asyncIterator]() { if (said?.length) yield said } }
  const go = async () => {
    if (method === 'GET' && route === '/world/stream') return world.stream(res, Number(url.searchParams.get('from') ?? 0) | 0, url.searchParams.get('packed') === '1')
    if (method === 'GET' && route === '/world/ground') return world.ground(res)
    if (method === 'POST' && ['ask', 'here', 'act', 'pick', 'drive', 'valet', 'passive'].includes(route.slice(7))) return world[route.slice(7)](req, res)
    if (method === 'POST' && route === '/world/say') return world.seat('say', await world.body(req, 2048), res)
    if (method === 'GET' && ['at', 'look', 'tops', 'things', 'rules'].includes(route.slice(7))) return world[route.slice(7)](url, res)
    if (method === 'GET' && route === '/world/realm') return world.realm(res)
    if (route === '/world/sky') return world.sky(req, res)
    return send(res, 404, 'not here')
  }
  go().catch((e) => { console.error(`${route}: ${e.stack ?? e}`); try { send(res, 500, 'the world could not do that') } catch { /* said */ } })
})

const marks = {}, mark = (what) => { marks[what] ??= Math.round(performance.timeOrigin + performance.now()) }
let gate = null, held = [], start
self.onmessage = (e) => {
  const m = e.data
  if (m.peer) return heardOfPeer(m)
  if (m.start) return void begin(m.start).catch((err) => postMessage({ failed: String(err.stack ?? err) }))
  if (m.stats) return postMessage({ stats: { fsCost: { ...fsCost }, marks, people: gate?.people() } })
  if (m.close) { gate?.close(m.close); return }
}
async function begin(o) {
  start = o
  mark('worker')
  useBroker((m) => postMessage(m))
  const kept = o.keep ? await keepFiles(['hosted/world.log', 'hosted/world.log.people.json', 'hosted/door.json']).then(() => true, (e) => { console.warn(`nothing is kept of this world: ${e}`); return false }) : false
  const get = async (name) => { const r = await fetch(new URL(name, o.bay)); return r.ok ? new Uint8Array(await r.arrayBuffer()) : null }
  const bytes = new Uint8Array(await (await fetch(o.pointer)).arrayBuffer()), said = JSON.parse(new TextDecoder().decode(bytes))
  const [core, heroes, squares, roadMarks, kerbs, bridges, landmarks, tunnels, rules] = await Promise.all([
    fetch(o.core).then((r) => r.arrayBuffer()).then((b) => new Uint8Array(b)),
    ...['heroes.json', 'marks-squares.bin', 'marks.bin', 'kerbs.bin', 'bridges.bin', 'landmarks.bin', 'tunnels.bin', said.rulesSha256 ? `rules-${said.rulesSha256}.bin` : 'rules.bin'].map(get),
  ])
  mark('packs')
  const ground = { release: said.release, pointer: o.pointer, bytes, heroes, squares, marks: roadMarks, kerbs, bridges, landmarks, tunnels, rules, arrive: o.arrive, remote: true, cache: '' }
  const build = { core: createHash('sha256').update(core).digest('hex'), bytes: core }
  const replace = (f, b) => { writeFileSync(`${f}.part`, b); renameSync(`${f}.part`, f) }
  // What was done in the city while its host was alone in it: the world's own log begins with it, as a kept file does.
  if (o.seed?.length && !(kept && existsSync('hosted/world.log') && readFileSync('hosted/world.log').length)) writeFileSync('hosted/world.log', Buffer.concat(o.seed.map(({ edit, box }, i) => frame(ECHO, i, Buffer.from(JSON.stringify({ by: 'the world', edit, box }))))))
  const { open } = createWorldHost({
    HOME: 'home', getActiveBuild: () => build, getPlugins: () => [], pluginsDir: '', fineDir: '', ground, GROUND_WAIT: 3000, TILES_MOST: 16, MOST: o.most ?? 8,
    anchorsFor: () => null, anchorsFile: (f) => `${f}.anchors.json`, replace, send, HEADERS: {}, BODY_MOST: 8 << 20,
    guide: () => '', groundWord: () => ({ release: ground.release, pointer: null, arrive: ground.arrive }),
    pluggedList: () => frame(PLUGGED, 0, Buffer.from('{"list":[]}')), plugged: new Map(), forgetStage: () => {}, staged: new Map(), STAGE_TTL: 60_000, skyAsked: true,
  })
  const world = open({ id: 'home', file: 'hosted/world.log', record: { name: '', about: '' } })
  // (The world's Worker has its copies: nothing here needs the big ones again.)
  for (const k of ['landmarks', 'marks', 'kerbs', 'bridges']) ground[k] = null
  mark('opened')
  gate = door({ world: 'http://world', fetch: router(world), master: o.master, name: `${o.name || 'Someone'}'s city`, about: '', most: o.most ?? 8, listed: false, pin: said.release, keep: 'hosted/door.json', password: null, admin: null, ports: null, addresses: null, unaddressed: true })
  void gate.lobby.then((l) => { mark('listed'); postMessage({ lobby: l, marks }) })
  // The host's own page: three ports for its three channels.
  const pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: 256 << 10 }, connectionState: 'connected', close() {} })
  gate.sit(pc)
  for (const [label, port] of Object.entries(o.local)) { const channel = new PortChannel(label, port); pc.dispatchEvent(Object.assign(new Event('datachannel'), { channel })); channel.dispatchEvent(new Event('open')) }
  postMessage({ open: true, kept, marks })
}
