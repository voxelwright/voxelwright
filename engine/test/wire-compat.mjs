// Pages and servers of different builds meet all day (#2387): every deploy leaves open pages behind, and the shared
// server follows a few minutes later. Most changes leave them able to read each other, so nobody is refused for a
// commit; they are for `PROTO` (page/wire.ts), which only a person can know to raise. This asks them to look. It takes
// what crosses the wire apart (what the page reads of each solver record, the kinds and the head of a frame, what the
// page asks and what the door says, the JSON of an echo or a person), and holds each part to the stamp beside it. It
// tries the code or reads its shape, never its text, so a comment or a tidier line changes nothing here. (That the core
// writes its records as the page reads them, in one build, is test/ffi-abi.mjs.)
//
//   node test/wire-compat.mjs            compares with test/wire-compat.json
//   node test/wire-compat.mjs --stamp    writes it, after you have settled whether PROTO is to be raised
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { admitted, enter } from '../page/door.ts'
import * as frames from '../page/frames.ts'
import { PILLAR, link } from '../page/link.ts'
import { createWheels, readWheels } from '../page/living/tyres.ts'
import { fits, read } from '../page/told.ts'
import { CHUNK, CHUNK_LEAST, PROTO, signed, unlike } from '../page/wire.ts'
import * as protocol from '../serve/protocol.mjs'

const STAMP = new URL('./wire-compat.json', import.meta.url), source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
/** What crosses, by part: anything JSON can hold. */
const parts = {}

// ── The solver's records: the core's own names and numbers, and what the page makes of each ──
const core = source('core/src/bodies/mod.rs').split('What the solver tells whoever draws')[1] ?? ''
const tags = Object.fromEntries([...core.slice(0, core.indexOf('\n\n')).matchAll(/^pub const (\w+): u32 = (\d+);/gm)].filter(([, name]) => !name.startsWith('SKIN_CUT_')).map(([, name, tag]) => [name, Number(tag)]))
assert.ok(tags.EDIT === 1 && tags.POSE === 14 && Object.keys(tags).length >= 20, 'the record numbers are not where this looks for them in core/src/bodies/mod.rs')
const plain = (v) => JSON.parse(JSON.stringify(v, (_, x) => (ArrayBuffer.isView(x) ? [...x] : x)))
let seed = 1
const chance = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
const bits = (x) => new Uint32Array(Float32Array.of(x).buffer)[0]
/** Payloads that tell one word from the next, as whole numbers, as floats and as flags. */
const fillings = [(i) => i + 1, (i) => bits(i + 0.5), chance, chance]
for (const [name, tag] of Object.entries(tags)) {
  const record = (n, fill) => {
    const words = Uint32Array.from({ length: n + 2 }, (_, i) => (i === 0 ? tag : i === 1 ? n : fill(i - 2)))
    // (A clip says how many words its mask has: 4 by 2 by 4 cells are one.)
    if (name === 'SKIN_CLIP' && n >= 8) words.set([4, 2, 4], 2 + 5)
    return words
  }
  const takes = Array.from({ length: 97 }, (_, n) => n).filter((n) => fits(tag, n, 2, n + 2, record(n, () => 0)))
  // The shortest it takes and the next: the fixed part, and one of what repeats.
  seed = tag + 1
  parts[`record ${name}`] = { tag, takes, reads: takes.slice(0, 2).flatMap((n) => fillings.map((fill) => plain(read(record(n, fill))))) }
}
seed = 1
parts['record WHEELS, its words'] = fillings.map((fill) => { const out = createWheels(); readWheels(Uint32Array.from({ length: 14 }, (_, i) => fill(i)), out); return plain(out) })

// ── Frames ──
// (What else that file says, such as what a slow reader is not sent, is the server's own affair.)
const kinds = Object.fromEntries(Object.entries(frames).filter(([, v]) => Number.isInteger(v) && v < 256))
assert.ok(kinds.LOG === 1 && Object.keys(kinds).length >= 13)
for (const [name, kind] of Object.entries(kinds)) if (name in protocol) assert.equal(protocol[name], kind, `frame ${name} is one number to the page (page/frames.ts) and another to the server (serve/protocol.mjs)`)
parts['frame kinds'] = { ...kinds, PILLAR }
parts['a frame\'s head'] = protocol.frame(1, 2, Buffer.from('abc')).toString('hex')
parts['message sizes and signed words'] = { CHUNK, CHUNK_LEAST, signed: signed('ab:cd') }

// ── The JSON in frames: the declarations the page reads them by, without their comments ──
{
  const printer = ts.createPrinter({ removeComments: true }), text = (node, file) => printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\s+/g, ' ')
  const parse = (path) => ts.createSourceFile(path, source(path), ts.ScriptTarget.Latest, true)
  const declared = (path, names) => {
    const file = parse(path), at = new Map(file.statements.filter((s) => ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)).map((s) => [s.name.text, s]))
    for (const name of names) {
      const d = at.get(name)
      assert.ok(d, `${path} no longer declares ${name}: say here what a page reads in its place`)
      parts[`JSON ${name}`] = ts.isInterfaceDeclaration(d) ? d.members.map((m) => text(m, file)).sort() : text(d.type, file)
    }
    return at
  }
  const line = declared('page/link.ts', ['Limbs', 'Echo', 'Realm', 'Someone', 'Offer', 'Shown', 'Plugged', 'PillarMessage'])
  declared('page/things.ts', ['Thing'])
  const heard = line.get('Link').members.filter((m) => ['onliving', 'onblow', 'onbodies', 'onsaid'].includes(m.name?.text))
  assert.equal(heard.length, 4)
  for (const m of heard) parts[`JSON ${m.name.text}`] = text(m.type, line.get('Link').getSourceFile())

  // What the door says: the fields of whatever it sends on a channel.
  const door = parse('door.mjs'), said = new Set()
  const walk = (node, each) => { each(node); ts.forEachChild(node, (n) => walk(n, each)) }
  const fields = (o, under) => {
    for (const p of o.properties) {
      if (ts.isSpreadAssignment(p)) { const inner = (n) => { if (ts.isObjectLiteralExpression(n)) fields(n, `${under}?`); else ts.forEachChild(n, inner) }; inner(p.expression); continue }
      const name = `${under}${p.name.text}`
      const value = ts.isPropertyAssignment(p) ? p.initializer : null
      if (value && ts.isObjectLiteralExpression(value)) fields(value, `${name}.`)
      else said.add(name)
    }
  }
  walk(door, (n) => {
    if (!ts.isCallExpression(n)) return
    const to = n.expression.getText(door), what = to === 'tell' ? n.arguments[1] : to.endsWith('.up.send') && ts.isCallExpression(n.arguments[0]) ? n.arguments[0].arguments[0] : null
    if (what && ts.isObjectLiteralExpression(what)) fields(what, to === 'tell' ? 'ctl ' : 'up ')
  })
  assert.ok(said.has('ctl pong') && said.has('ctl welcome.you') && said.has('up stream'), `what the door says was not found in door.mjs: ${[...said].join(', ')}`)
  parts['what the door says'] = [...said].sort()
}

// ── What a page says: its own door and line, asked for one of everything ──
class Channel extends EventTarget { readyState = 'open'; sent = []; send(m) { this.sent.push(typeof m === 'string' ? JSON.parse(m) : `${m.byteLength} bytes`) } }
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)) }
{
  const ch = { ctl: new Channel(), down: new Channel(), up: new Channel() }, pc = Object.assign(new EventTarget(), { sctp: { maxMessageSize: CHUNK }, close() {} })
  const door = admitted(pc, ch, { you: 'ada', name: 'Ada' }, null), quiet = (p) => p.catch(() => {})
  void quiet(door.fetch('/world/ask', { method: 'POST', body: '{}' })); void door.may(); void door.people()
  const { lobby } = door
  void lobby.admin('x'); void lobby.who(); void lobby.kick('x'); void lobby.ban('x'); void lobby.unban('x'); void lobby.bans(); void lobby.lock('x'); void lobby.most(2); void lobby.build('admins'); void lobby.say('x'); void lobby.rename('x', 'y')
  await settle()
  for (const m of ch.ctl.sent) if (m.ping !== undefined) m.ping = typeof m.ping
  parts['what a page says to the door'] = { ctl: ch.ctl.sent, up: ch.up.sent }
  door.lost('the check is over')

  const asked = [], l = link('/world', { you: 'ada', pin: null, lost() {}, fetch: async (path, o = {}) => { const body = o.body ? JSON.parse(o.body) : null; if (body?.seq) body.seq = 'grows'; asked.push([o.method ?? 'GET', path, body]); return path.includes('/stream') ? new Response(new ReadableStream({})) : new Response('') } })
  l.pick('r', 'i', 'p'); l.act('r', 'i', 'down', [1, 2, 3], [4, 5, 6]); void l.drive('t', 1, 2, 3, 'roll', true, 0.5); void l.ride('t', true)
  l.here([1, 2, 3], 4, 'Ada', [0, 0, 0, 1], { n: 1, name: 'wave', over: 2 }); l.say('Ada', 'hello'); void l.ask({ thing: { id: 't' } })
  l.postMessage({ blast: [1, 2, 3], radius: 4, spark: true }); l.postMessage({ edit: Int32Array.of(1, 2), release: [1, 2, 3] }); l.postMessage({ ignite: [1, 2, 3], radius: 1 }); l.postMessage({ ball: { from: [1, 2, 3], speed: [4, 5, 6], radius: 1, kind: 12 } })
  await settle()
  parts['what a page asks of the world'] = asked
}

// ── A hello, and what a page says when it is refused one for its protocol ──
{
  let refusal = null, hello = null
  const line = 'a=fingerprint:sha-256 AA:BB'
  globalThis.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = 'complete'; sctp = { maxMessageSize: CHUNK }; localDescription = { sdp: line }
    createDataChannel(name) { const c = new Channel(); if (name === 'ctl') c.send = (m) => { hello = JSON.parse(m).hello; setImmediate(() => c.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ refuse: refusal }) }))) }; return c }
    async createOffer() { return {} } async setLocalDescription() {} async setRemoteDescription() {} close() {}
  }
  const fetched = globalThis.fetch
  globalThis.fetch = async (url) => !String(url).startsWith('http://127.0.0.1:1/') ? new Response('', { status: 404 }) : Response.json(String(url).endsWith('/join') ? { sdp: line } : String(url).endsWith('/ice') ? { iceServers: [] } : { pin: 'town' })
  const refused = async (r) => { refusal = r; return enter({ master: 'http://127.0.0.1:1', lobby: 'x', name: 'Ada' }).then(() => assert.fail('it was let in'), (e) => [e.why, e.message]) }
  const older = ['older', 'The server did not let this page in: This page is older than the server. Reload it.']
  const newer = ['newer', 'The server did not let this page in: The server is about to update to this version. Try again in a few minutes.']
  assert.deepEqual(await refused({ why: 'no', proto: PROTO + 1 }), older)
  assert.deepEqual(await refused({ why: 'no', proto: PROTO - 1 }), newer)
  assert.deepEqual(await refused({ why: `this server speaks protocol ${PROTO + 1}` }), older, 'a door from before it sent its number')
  assert.equal((await refused({ why: 'this server is the generated town, and your page was made for another world' }))[0], 'pin')
  assert.deepEqual(await refused({ why: 'no', proto: 'x' }), ['other', 'The server did not let this page in: no'])
  assert.equal(unlike(PROTO, PROTO), null)
  globalThis.fetch = fetched
  parts['a hello'] = Object.fromEntries(Object.entries(hello).map(([k, v]) => [k, typeof v]))
}
// The master is another program with a protocol of its own: raising PROTO must not cost every server its place on the list.
const masters = /hello\.proto != (\d+)/.exec(source('../services/master/src/host.rs'))?.[1], ours = /const MASTER_PROTO = (\d+)/.exec(source('door.mjs'))?.[1]
assert.ok(masters && masters === ours, `door.mjs says protocol ${ours} to a master that speaks ${masters}`)

// ── The stamp ──
const now = { proto: PROTO, parts: Object.fromEntries(Object.entries(parts).map(([name, v]) => [name, createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16)])) }
const was = (() => { try { return JSON.parse(readFileSync(STAMP, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return { proto: 0, parts: {} }; throw e } })()
const changed = [...new Set([...Object.keys(was.parts), ...Object.keys(now.parts)])].filter((k) => was.parts[k] !== now.parts[k])
if (PROTO < was.proto) { console.error(`wire-compat: PROTO is ${PROTO} and was ${was.proto}. It only goes up: a page of either would take the other for its own.`); process.exit(1) }
if (process.argv.includes('--stamp')) {
  writeFileSync(STAMP, `${JSON.stringify(now, null, 2)}\n`)
  console.log(`wire-compat: stamped at protocol ${PROTO} (${changed.length ? `changed: ${changed.join('; ')}` : 'nothing had changed'})`)
  process.exit(0)
}
if (changed.length || PROTO !== was.proto) {
  if (changed.length) console.error(`wire-compat: what crosses the wire between a page and a server has changed since it was stamped at protocol ${was.proto}:\n${changed.map((k) => `  ${k}`).join('\n')}`)
  console.error(PROTO !== was.proto ? `wire-compat: PROTO went from ${was.proto} to ${PROTO}. Stamp it: node test/wire-compat.mjs --stamp`
    : `Pages and servers of different builds talk to each other all day. If a page and a server on either side of this change
would misread each other, raise PROTO in engine/page/wire.ts: the older of them is then told what to do. If they would
not (a new field the other leaves alone, a new record it skips), leave it. Either way, stamp it again, in engine/:
  node test/wire-compat.mjs --stamp`)
  process.exit(1)
}

// ── The check itself, on a page/told.ts changed as it is read ──
if (!process.env.WIRE_COMPAT_AGAIN) {
  const again = (from, to) => {
    const hook = `import { registerHooks } from 'node:module'; import { readFileSync } from 'node:fs'; import { fileURLToPath } from 'node:url'
      registerHooks({ load(url, context, next) { if (!url.endsWith('/page/told.ts')) return next(url, context)
        const text = readFileSync(fileURLToPath(url), 'utf8'), changed = text.replace(${JSON.stringify(from)}, ${JSON.stringify(to)}); if (changed === text) throw new Error('nothing to change')
        return { format: 'module-typescript', source: changed, shortCircuit: true } } })`
    return spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, fileURLToPath(import.meta.url)], { env: { ...process.env, WIRE_COMPAT_AGAIN: '1' }, encoding: 'utf8' })
  }
  const stride = again('[LIVE]: 12', '[LIVE]: 13')
  assert.equal(stride.status, 1, `a changed stride passes: ${stride.stdout}${stride.stderr}`)
  assert.match(stride.stderr, /\n {2}record LIVE\n(?! {2}record)/, 'and it is named, alone')
  assert.match(stride.stderr, /raise PROTO/)
  const field = again('took: n === STRUCK_SHORT ? [f[at + 5], f[at + 5]] : [f[at + 10], f[at + 11]]', 'took: n === STRUCK_SHORT ? [f[at + 5], f[at + 5]] : [f[at + 11], f[at + 10]]')
  assert.match(field.stderr, /record STRUCK/, 'two words of a record read the other way round')
  const comment = again('/** Bodies that are cells again, and where they lay. */', '/** Said another way. */')
  assert.equal(comment.status, 0, `a changed comment fails: ${comment.stderr}`)
}
console.log(`wire-compat: ok (${Object.keys(parts).length} parts of the wire as stamped at protocol ${PROTO}; a changed stride and a swapped field are caught, a changed comment is not; a page refused for its protocol says what to do)`)
process.exit(0)
