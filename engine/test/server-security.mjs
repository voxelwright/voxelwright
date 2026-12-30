// Bounded checks of the admission rules and a temporary world's storage.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { named } from '../guard.mjs'
import { budgetOf, passwordAsked, passwordTries, seatConflict, selectedAddress, shotCost } from '../door.mjs'
import askPlugin from '../plugins/ask/world.ts'
import { rowsOf } from '../plugins/build/world.ts'
import { placement } from '../workshop/route.ts'
import { serve } from './kit.mjs'

// The WebRTC library has its own OpenSSL linked in, and whoever can send this machine a packet reaches it. 1.1.1 came in
// unseen that way, long after its fixes stopped: 3.5 gets them until April 2030.
const natives = new URL('../node_modules/@node-datachannel/', import.meta.url)
for (const build of readdirSync(natives)) assert.match(readFileSync(new URL(`${build}/node_datachannel.node`, natives)).toString('latin1'), /OpenSSL 3\.5\.\d+ /, `${build} has an OpenSSL line that is not the one looked at`)
assert.ok(named('Host.Tailnet.ts.net:443'))
for (const host of ['.ts.net', 'foo..ts.net', 'two names.ts.net', 'a/b.ts.net']) assert.equal(named(host), false)
const pc = { sctp: { transport: { iceTransport: { getSelectedCandidatePair: () => null } } } }
assert.equal(selectedAddress(pc), null)
pc.sctp.transport.iceTransport.getSelectedCandidatePair = () => ({ remote: { address: '192.0.2.1' } })
assert.equal(selectedAddress(pc), '192.0.2.1')
const passwords = passwordTries(2)
assert.equal(passwords.reserve(['first']), 0)
assert.ok(passwords.reserve(['first']) > 0)
assert.equal(passwords.reserve(['second']), 0)
assert.ok(passwords.reserve(['third']) > 0)
passwords.passed(['second'])
assert.equal(passwords.reserve(['third']), 0)
// Friends who join together from one home, all with the right password, are all let in: a try counts against its address
// until it proves right, and the second one's was refused as a guess made too soon.
{
  let held = 'fern-gate-7'
  const waiting = [], turn = () => new Promise((r) => setTimeout(r, 1)), ask = passwordAsked(passwordTries(), () => held, (given, then) => new Promise((done) => waiting.push(() => done(given === then))))
  const come = (who, given, home = 'a:home') => ask(given, [who, home], home)
  const friends = [come('c:1', 'fern-gate-7'), come('c:2', 'fern-gate-7'), come('c:3', 'fern-gate-7')], away = come('c:4', 'fern-gate-7', 'a:away')
  await turn()
  assert.equal(waiting.length, 2, 'one check at a time from one address, and another address waits for nobody')
  for (let i = 0; i < 4; i++) { waiting.shift()?.(); await turn(); waiting.shift()?.(); await turn() }
  assert.deepEqual(await Promise.all([...friends, away]), [null, null, null, null], 'everyone who gave the password is let in')
  // Guesses sent together are still held back as guesses sent one by one are.
  const guesses = [come('c:5', 'one'), come('c:6', 'two')]
  await turn(); waiting.shift()(); await turn()
  assert.equal(waiting.length, 0)
  assert.deepEqual(await Promise.all(guesses), ['wrong password', 'too many wrong passwords: wait 2 s'])
  // The password changes while it is checked: the old one lets nobody in.
  const late = come('c:7', 'fern-gate-7', 'a:elsewhere')
  await turn(); held = 'new-gate-8'; waiting.shift()()
  assert.equal(await late, 'the password has just changed: join again')
}
const rider = { riding: 'bike' }, visitor = {}
assert.ok(seatConflict(visitor, { id: 'bike', on: true }, [rider]))
assert.ok(seatConflict(rider, { id: 'cart', on: true }, []))
assert.equal(seatConflict(rider, { id: 'bike', on: false }, []), null)
assert.ok(seatConflict(visitor, { id: 'bike' }, []))
// Everything the world keeps for good is counted: picking up, putting down and throwing were not, and a loop of them filled its file.
assert.equal(budgetOf({ edit: [1, 0], thing: { id: 'a' } }), 'made')
for (const ask of [{ thing: { id: 'a' } }, { hold: 'a' }, { put: true }, { throw: true, to: [1, 0, 0] }]) assert.equal(budgetOf(ask), 'changed', JSON.stringify(ask))
// What a weapon does has a budget of its own: a rocket a second all day, and the biggest blast a few times at once.
for (const ask of [{ blast: [0, 0, 0] }, { ignite: [0, 0, 0] }, { ball: {} }]) assert.equal(budgetOf(ask), 'shot', JSON.stringify(ask))
assert.deepEqual([1, 12, 24, 40, NaN, -3, 1e9].map((radius) => shotCost({ blast: [0, 0, 0], radius })), [1, 1, 4, 12, 1, 1, 12])
assert.equal(shotCost({ ball: {} }), 1)
assert.equal(budgetOf({ by: 'visitor' }), null)
// Said to be a new thing as well, it is still done, and counted, as what it names.
for (const [ask, budget] of [[{ blast: [0, 0, 0] }, 'shot'], [{ hold: 'a' }, 'changed'], [{ put: true }, 'changed'], [{ throw: true }, 'changed'], [{ ignite: [0, 0, 0] }, 'shot'], [{ ball: {} }, 'shot'], [{ edit: 0 }, 'changed']]) assert.equal(budgetOf({ edit: [1, 0], thing: { id: 'a' }, ...ask }), budget, JSON.stringify(ask))
assert.equal(seatConflict(visitor, { id: 'bike', on: true }, []), null)
for (const w of [{ at: [1, 2], facing: 'south' }, { at: [1, NaN, 3], facing: 'south' }, { at: [1, 2, 3], facing: 'up' }]) assert.equal(placement(w), undefined)
assert.deepEqual(placement({ at: [1, 2, 3], facing: 'west' }), { at: [1, 2, 3], facing: 'west' })
let received
askPlugin({ hear: (_, event, data) => { received = { event, ...data } } }).does.ask({ id: 'sender' }, { id: 'question', of: 'recipient', by: 'other', ask: 'other' }, 0, assert.fail)
assert.deepEqual(received, { event: 'asked', by: 'sender', ask: 'question' })
assert.throws(() => rowsOf([['room', 'wood', '2:4', 0, 0, 0, 16, 16, 16, 'constructor']], [0, 0, 0], () => 0), /doorway/)

const dir = mkdtempSync(join(tmpdir(), 'world-security-'))
const args = ['--world', join(dir, 'world.log')]
let server = await serve('/dev/null', args)
try {
  const post = (body) => fetch(server.url + '/world/ask', { method: 'POST', body: JSON.stringify(body) })
  const as = { things: 4, cells: 100, at: [0, 200, 0], reach: 100 }
  const row = { edit: [1, 1, 0, 1, 200, 0, 1], release: as.at }
  const thing = { id: 'block', name: 'block', at: as.at, size: [1, 1, 1], facing: 'north' }
  assert.equal((await post({ as, by: 'visitor', ...row })).status, 403)
  assert.equal((await post({ as, by: 'visitor', blast: [150, 200, 0], radius: 1 })).status, 403)
  assert.equal((await post({ by: 'owner', ...row, thing, wait: true })).status, 202)
  for (const action of [{ blast: as.at, radius: 1 }, { ignite: as.at, radius: 1 }, { ball: { from: as.at, speed: [1, 1, 1], radius: 1, kind: 1 } }, { ...row, thing: { ...thing, id: 'overlap' } }]) {
    assert.equal((await post({ as, by: 'visitor', ...action })).status, 403)
  }
  const tile = await fetch(server.url + '/bay/earth/10n4250/0/0_0.bay', { headers: { origin: 'https://example.invalid' } })
  assert.equal(tile.status, 403)
  const csp = (await fetch(server.url)).headers.get('content-security-policy')
  assert.match(csp, /default-src 'self'/)
  assert.match(csp, /frame-ancestors 'self'/)
  const upload = (v) => fetch(server.url + '/world/fine', { method: 'POST', body: Uint8Array.of(v, 0), headers: { 'x-world-stranger': 'visitor' } }).then(r => r.json())
  const { kept } = await upload(1), unused = await upload(2)
  assert.ok(existsSync(join(dir, 'world.fine', kept + '.gz.stage')))
  const motor = { front: 0, grip: 1, power: 20, top: 10, steer: 1, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 20, feet: [] }
  const controls = { scheme: 'drive', motor, fine: [{ size: [1, 1, 1], low: [0, 0, 0], per: 1, kept }] }
  assert.equal((await post({ as, by: 'owner', thing: { id: 'block', controls } })).status, 202)
  // A lobby page brings its car to life with where its riders sit when it is cut (#332, page/living.ts `car`): taken,
  // and kept; out of its body, or with more than a cut car says, refused.
  const carSize = [42, 10, 18]
  assert.equal((await post({ by: 'owner', edit: [1, 1, 10, 11, 200, 0, 1], release: as.at, thing: { id: 'car', name: 'car', at: as.at, size: carSize, facing: 'north' }, wait: true })).status, 202)
  const seats = [[19.5, -2.2, 5.5], [19.5, -2.2, 12.5]], eye = [19, 10, 5.5]
  const bare = { seats: seats.map(([x, y, z]) => [x, y - 3, z]), eye: [eye[0], eye[1] - 3, eye[2]] }
  const carControls = { scheme: 'drive', motor, seats, eye, size: carSize, bare }
  const alive = await post({ as, by: 'owner', thing: { id: 'car', controls: carControls } })
  assert.equal(alive.status, 202, `a car brought to life with its cut seats is taken: ${await alive.text()}`)
  let record
  for (let i = 0; i < 100 && !record?.controls?.bare; i++) { record = (await (await fetch(server.url + '/world/things')).json()).find?.((t) => t.id === 'car'); if (!record?.controls?.bare) await new Promise(r => setTimeout(r, 50)) }
  assert.deepEqual(record?.controls?.bare, bare, 'and kept with them')
  for (const [why, wrong] of [['a seat off its body', { ...bare, seats: [[19.5, -40, 5.5]] }], ['nine seats', { ...bare, seats: Array(9).fill(bare.seats[0]) }], ['an eye off its body', { ...bare, eye: [19, 60, 5.5] }], ['something else', { ...bare, hat: 1 }], ['no seats', { eye: bare.eye }], ['a list', [bare]], ['null', null]]) {
    assert.equal((await post({ as, by: 'owner', thing: { id: 'car', controls: { ...carControls, bare: wrong } } })).status, 403, `a cut car's controls with ${why} are refused`)
  }
  const file = join(dir, 'world.fine', kept + '.gz')
  for (let i = 0; i < 100 && !existsSync(file); i++) await new Promise(r => setTimeout(r, 50))
  assert.ok(existsSync(file))
  server.stop()
  server = await serve('/dev/null', args)
  assert.equal((await fetch(server.url + '/world/fine/' + unused.kept, { method: 'HEAD' })).status, 404)
  assert.equal((await fetch(server.url + '/world/fine/' + kept, { method: 'HEAD' })).status, 200)
  console.log('server security checks passed')
} finally { server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
