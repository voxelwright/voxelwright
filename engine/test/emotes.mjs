// The player's emotes (#1968), with no page drawn: what ends one, what a world tells the others of it, what a rule may ask
// for by a clip's name, and how emotes are dealt to the wheel's bays. That a rig without the clip plays the donor's is
// `kits/test/character-motion.mjs`.
//
//   node engine/test/emotes.mjs
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, prepend() {}, remove() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { person } = await import('../page/person.ts')
const { createToldScratch } = await import('../page/told.ts')
const { learnEmotes } = await import('../page/emotes.ts')
const { emoteBays } = await import('../page/play-hud/emote-wheel.ts')
const { serve } = await import('./kit.mjs')

const failures = []
const check = async (what, fn) => { try { await fn(); console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}: ${e.message}`) } }
learnEmotes([{ name: 'Wave', duration: 0.53 }, { name: 'Shrug', duration: 0.1 }])

/** Someone standing still on the ground, their keys in `held`. */
const standing = () => {
  const ID = 7, held = new Set(), from = [], modes = []
  const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: 0 }
  const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input: { held: (k) => held.has(k), turn: () => [0, 0], stick: [0, 0], push: (m) => { modes.push(m); return () => {} } }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from, draw() {} }, seed: 1 })
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: ID, com: [2, 8, 1] })
  me.heard({ figure: ID, bodies: 1 }, made)
  const frame = (feet = 1) => {
    const { told } = createToldScratch()
    told.moves.push({ id: ID, pos: [1000, 200, 1000], rot: [0, 0, 0, 1] })
    told.live.push({ id: ID, speed: 0, feet, touches: 0, go: 0, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
    me.heard({ step: true, steps: 2, simDt: 1 / 60, bodies: 1 }, told)
    me.frame(1 / 60)
    return from[0](null, 0)[0]
  }
  frame(); frame()
  return { me, held, frame, press: (code) => modes.findLast((m) => m.name === 'afoot').key(code, {}) }
}

await check('someone standing waves until they do something else', () => {
  const { me, frame } = standing()
  assert.equal(me.emote('cartwheel'), false)
  assert.equal(me.emoting, null)
  assert.equal(me.emote('wave'), true)
  for (let i = 0; i < 90; i++) frame()
  assert.equal(me.emoting?.name, 'wave')
  assert.equal(frame().moveName, 'wave')
  const { n } = me.emoting
  me.emote('wave')
  assert.ok(me.emoting.n > n, 'chosen again, it is another one')
})
const ends = {
  walking: ({ held }) => held.add('KeyW'),
  crouching: ({ held }) => held.add('KeyC'),
  jumping: ({ press }) => press('Space'),
  'taking something up': ({ me }) => { me.carry = [] },
  'getting into a car': ({ me }) => { me.carEntryPose = { at: [0, 0, 0], yaw: 0 }; me.carEntryPose = null },
  'a knockdown': ({ me }) => me.down(1),
  'the phone': ({ me }) => { me.phoneReading = true },
  "a rule's move": ({ me }) => { me.limbs = { move: { n: 1, name: 'sit' } } },
  'going up to fly': ({ me }) => { me.walk(false); me.walk(true) },
}
for (const [what, does] of Object.entries(ends)) await check(`${what} ends it at once`, () => {
  const who = standing()
  assert.equal(who.me.emote('wave'), true)
  who.frame()
  does(who)
  if (who.me.feet) assert.notEqual(who.frame()?.moveName, 'wave')
  assert.equal(who.me.emoting, null)
})
await check('the wheel is offered only when the body would do an emote', () => {
  assert.equal(standing().me.canEmote, true)
  // (Each of these lasts. Reading the phone on arrival once let the wheel open, take the choice and do nothing.)
  for (const what of ['taking something up', 'a knockdown', 'the phone', "a rule's move"]) {
    const who = standing()
    ends[what](who)
    assert.equal(who.me.canEmote, false, what)
    assert.equal(who.me.emote('wave'), false, what)
  }
})
await check('one played through is over, and nobody starts one while walking', async () => {
  const who = standing()
  who.me.emote('shrug')
  who.frame()
  assert.equal(who.me.emoting?.name, 'shrug')
  // (`shrug` is also a move of the cell figure, over a second long. The clip is what is drawn, so its length counts.)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(who.frame().moveName, undefined)
  assert.equal(who.me.emoting, null)
  who.held.add('KeyW')
  who.me.emote('wave')
  who.frame()
  assert.equal(who.me.emoting, null)
})
await check('the first eight have a bay each, the rest share', () => {
  const named = (n) => Array.from({ length: n }, (_, i) => ({ name: `e${i}`, label: `E${i}` }))
  assert.deepEqual(emoteBays(named(1)).map((b) => b.length), [1, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(emoteBays(named(10)).map((b) => b.map((e) => e.name).join()), ['e0,e8', 'e1,e9', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'])
})

const server = await serve('/dev/null', ['--world', join(mkdtempSync(join(tmpdir(), 'engine-emotes-')), 'world.log')])
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const post = async (path, body) => { const r = await fetch(`${server.url}/world/${path}`, { method: 'POST', body: JSON.stringify(body) }); if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`); return r.json() }
try {
  // What everyone else's page is told of them, from now on.
  const told = new Map(), reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  void (async () => {
    let held = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      held = Buffer.concat([held, value])
      let at = 0
      while (held.length - at >= 12 && held.length - at >= 12 + held.readUInt32LE(at + 8)) {
        const size = held.readUInt32LE(at + 8)
        if (held.readUInt32LE(at) === 5) { const who = JSON.parse(held.subarray(at + 12, at + 12 + size).toString()); told.set(who.by, who) }
        at += 12 + size
      }
      held = held.subarray(at)
    }
  })().catch(() => {})
  /** Says where iris is, as her page does, and gives what the others are told of her next. */
  const here = async (emote) => {
    told.delete('iris')
    await post('here', { by: 'iris', name: 'Iris', at: [700, 180, 4040], yaw: 0, ...(emote ? { emote } : {}) })
    for (const end = Date.now() + 5000; Date.now() < end; await wait(10)) if (told.has('iris')) return told.get('iris').move
    throw new Error('nobody was told where she is')
  }
  await check('the others are told of an emote for as long as it is said', async () => {
    assert.equal(await here(), undefined)
    const first = await here({ n: 41, name: 'wave' }), again = await here({ n: 41, name: 'wave' })
    assert.equal(first?.name, 'wave')
    assert.equal(again.n, first.n, 'said again, it is the same one')
    assert.equal(again.since, first.since)
    assert.equal(await here(), undefined, 'no longer said, it is over')
    assert.equal(await here({ n: 41, name: 'wave' }), undefined, 'a telling that came late does not start it again')
    assert.equal((await here({ n: 42, name: 'wave' }))?.name, 'wave')
  })
  await check('a page may ask for the wheel\'s emotes and nothing else', async () => {
    for (const name of ['cartwheel', 'car_pull', 'sit', 'get up prone', 'constructor', '__proto__', '<b>', 'w'.repeat(500)]) assert.equal(await here({ n: 43, name }), undefined, name)
    for (const emote of [{ n: 'x', name: 'wave' }, { n: 44, name: 7 }, 'wave', [1]]) assert.equal(await here(emote), undefined, JSON.stringify(emote))
  })
  await check('a rule may ask for a clip of the donor pack by name, and is told of a name there is not', async () => {
    await post('join', { by: 'wren', at: [700, 4011] })
    await post('ask', { by: 'tester', rule: { id: 'mime', name: 'A mime', source: `
on('start', (world) => { world.actor('mime', { name: 'Mime', at: [708, 4010] }) })
on('said', (world, e) => { world.actor('mime', { move: e.text }) })` } })
    const until = async (what, ask) => { for (const end = Date.now() + 8000; Date.now() < end; await wait(50)) { const v = await ask(); if (v) return v } throw new Error(`never: ${what}`) }
    await until('the mime is there', () => told.get('mime/mime'))
    await post('say', { by: 'wren', text: 'Vault Low Cover' })
    await until('it vaults', () => told.get('mime/mime').move?.name === 'Vault Low Cover')
    await post('say', { by: 'wren', text: 'cartwheel' })
    await until('the rule is told', async () => /not a move with a name/.test((await (await fetch(`${server.url}/world/rules`)).json()).find((r) => r.id === 'mime')?.error ?? ''))
  })
  void reader.cancel()
} finally { server.stop() }
console.log(failures.length ? `\nemotes: ${failures.length} failed` : '\nemotes: every check passed')
process.exit(failures.length ? 1 : 0)
