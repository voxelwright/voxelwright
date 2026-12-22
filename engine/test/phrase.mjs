// A server's phrase, its ping port and the password it asks for once (#2386), on the real master and server.mjs with
// clients on the wire (test/lobby.mjs; no page): the phrase finds the server through restarts of either end, and
// whoever gave the password that holds is let in again without it, and nobody else is.
//
//   node test/phrase.mjs [--ports 6090]
//
// Ports (from --ports): +1 the master, +2 the world's server, UDP +3 the pings, +4 to +9 the door's ICE.
import { spawn, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { arg, here } from './kit.mjs'
import { wire } from './lobby.mjs'
import { comesBack } from '../page/door.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const PORTS = Number(arg('ports', '6090')), port = (n) => PORTS + n, MASTER = `http://127.0.0.1:${port(1)}`
const scratch = mkdtempSync(join(tmpdir(), 'engine-phrase-')), file = (name, words) => { const f = join(scratch, name); if (words) writeFileSync(f, `${words}\n`, { mode: 0o600 }); return f }
const stops = []
const finish = (code) => { for (const s of stops.reverse()) { try { s() } catch { /* gone */ } } rmSync(scratch, { recursive: true, force: true }); process.exit(code) }
process.on('uncaughtException', (e) => { console.error(e); finish(1) })
process.on('unhandledRejection', (e) => { console.error(e); finish(1) })

const masterDir = resolve(here, '..', 'services', 'master')
// (Built each time: a master from before phrases would answer everything here but them.)
if (spawnSync('cargo', ['build', '--release', '--quiet'], { cwd: masterDir, stdio: 'inherit' }).status !== 0) { console.error('the master did not build'); process.exit(1) }
file('phrase-key', 'a phrase key for this check, 32 or over')
async function openMaster() {
  const p = spawn(join(masterDir, 'target', 'release', 'village-master'), ['--listen', `127.0.0.1:${port(1)}`, '--phrase-key-file', file('phrase-key'), '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000'], { stdio: 'ignore' })
  stops.push(() => p.kill('SIGKILL'))
  for (let i = 0; ; i++) { try { await fetch(MASTER); return p } catch { if (i > 100) throw new Error('the master did not start'); await wait(100) } }
}
async function openServer(password, more = []) {
  const p = spawn('node', ['server.mjs', '--world', file('world.log'), '--port', String(port(2)), '--master', MASTER, '--name', 'Fern Hollow', '--password-file', file('password', password), '--admin-password-file', file('admin', 'amber-lantern-42'), '--ice-ports', `${port(4)}-${port(9)}`, '--ping-port', String(port(3)), ...more], { cwd: here, stdio: ['ignore', 'pipe', 'pipe'] })
  stops.push(() => p.kill('SIGKILL'))
  const said = []
  p.stderr.on('data', (d) => { const t = String(d); if (!/ExperimentalWarning|trace-warnings/.test(t)) process.stderr.write(`  server: ${t}`) })
  const phrase = await new Promise((done, no) => {
    p.stdout.on('data', (d) => { said.push(String(d)); const m = /phrase ([a-z]+-[a-z]+-[a-z]+):/.exec(said.join('')); if (m) done(m[1]) })
    p.on('exit', (code) => no(new Error(`the server ended (${code}): ${said.join('').slice(-400)}`)))
  })
  const over = new Promise((done) => p.on('exit', done))
  return { phrase, over, said: () => said.join(''), ask: (signal) => p.kill(signal), stop: () => { p.kill('SIGINT'); return over } }
}
const ended = (p) => new Promise((done) => { p.on('exit', done); p.kill('SIGINT') })

let master = await openMaster(), server = await openServer('fern-gate-7')
const { phrase } = server
const record = async () => { const r = await fetch(`${MASTER}/lobbies/${phrase}`); return r.ok ? r.json() : null }
const seen = await record()
check(seen?.name === 'Fern Hollow' && seen.locked === true && seen.phrase === phrase, `the phrase ${phrase} finds the server`)
check(seen?.ping === `127.0.0.1:${port(3)}`, `the list says where to ping it (${seen?.ping})`)

const ada = generateKeyPairSync('ec', { namedCurve: 'P-256' }), bram = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const join1 = (name, keys, password) => wire(name, { master: MASTER, lobby: phrase, pin: 'town', keys, password, stops })
check((await join1('Ada', ada)).why === 'this server asks for a password', 'nobody new is let in without the password')
let one = await join1('Ada', ada, 'fern-gate-7')
check(!!one.you && one.server.phrase === phrase, 'the password lets Ada in, and the server tells her page its phrase')
one.close(); await wait(300)
one = await join1('Ada', ada)
check(!!one.you, 'Ada is let in again without it')
check((await join1('Bram', bram)).why === 'this server asks for a password', 'and Bram, who never gave it, is not')

// ── The server starts again: same phrase, and it still knows Ada ──
await server.stop()
for (let i = 0; i < 50 && await record(); i++) await wait(100)
check(await record() === null, 'a server that stopped is found by nobody')
server = await openServer('fern-gate-7')
check(server.phrase === phrase, 'started again, it has the same phrase')
one = await join1('Ada', ada)
check(!!one.you, 'and lets Ada in without the password')

// ── The master starts again: it kept nothing, and the server comes back to the same phrase ──
await ended(master)
master = await openMaster()
for (let i = 0; i < 100 && !(await record()); i++) await wait(100)
check((await record())?.phrase === phrase, 'the master started again, and the same phrase finds the server')
check((await one.ctl({ people: true })).ok === true, 'and Ada, who was playing, noticed nothing')

// ── Friends in one house who click the link together ──
const house = await Promise.all(['Cleo', 'Dov', 'Esme', 'Finn'].map((name) => join1(name, generateKeyPairSync('ec', { namedCurve: 'P-256' }), 'fern-gate-7')))
check(house.every((h) => h.you), `four who gave the right password at once from one address are all let in (${house.map((h) => h.why ?? 'in').join(', ')})`)
for (const h of house) h.close?.()
await wait(300)

// ── A kick and a new password both end it ──
const warden = await join1('Warden', bram, 'fern-gate-7')
await warden.ctl({ admin: 'amber-lantern-42' })
await warden.ctl({ lobby: { op: 'kick', you: one.you } })
check(!comesBack(await one.gone), `a page that was kicked does not come back by itself ("${await one.gone}")`)
check((await join1('Ada', ada)).why === 'this server asks for a password', 'someone kicked gives the password again')
await wait(2100)
one = await join1('Ada', ada, 'fern-gate-7')
check(!!one.you, 'and is let in with it')
await warden.ctl({ lobby: { op: 'password', password: 'new-gate-8' } })
one.close(); await wait(300)
check((await join1('Ada', ada)).why === 'this server asks for a password', 'a new password is asked of everyone')
await server.stop()
check(comesBack(await warden.gone), `a page told the server stops comes back by itself ("${await warden.gone}")`)
server = await openServer('fern-gate-7')
check((await join1('Bram', bram)).why === 'this server asks for a password', 'and so is one from the file that is not the last one')

await server.stop()

// ── A newer version is in place: the server ends by itself, so that whatever runs it starts the new one ──
const still = (s) => Promise.race([s.over.then((code) => `ended ${code}`), wait(2500).then(() => 'up')])
server = await openServer('fern-gate-7', ['--leave-wait', '4'])
one = await join1('Ada', ada, 'fern-gate-7')
server.ask('SIGHUP')
check(await still(server) === 'up' && (await one.ctl({ people: true })).ok, 'one that can wait stays while Ada plays')
one.close()
check(await still(server) === 'ended 0', 'and ends once she has left')
check(/stopped: every world is in its file/.test(server.said()), 'with every world in its file first')
server = await openServer('fern-gate-7', ['--leave-wait', '4'])
one = await join1('Ada', ada, 'fern-gate-7')
server.ask('SIGUSR2')
check(await still(server) === 'up' && one.told().some((t) => /new version.*starts again in 4 seconds/.test(t)), `one that cannot tells her (${one.told().join(' | ')})`)
server.ask('SIGUSR2')
check(await still(server) === 'ended 0' && /new version/.test(await one.gone) && comesBack(await one.gone), `and ends when it said it would, whoever plays, in words her page comes back from ("${await one.gone}")`)

console.log(failures.length ? `\nphrase: ${failures.length} failed` : '\nphrase: all passed')
finish(failures.length ? 1 : 0)
