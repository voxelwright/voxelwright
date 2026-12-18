// The player's emotes (#1968), with no page drawn: what ends one, what a world tells the others of it, what a rule may ask
// for by a clip's name, and how emotes are dealt to the wheel's bays. That a rig without the clip plays the donor's is
// `kits/test/character-motion.mjs`.
//
//   node engine/test/emotes.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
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
const { moveName, moveOf, NAMED } = await import('../page/moves.ts')
const { emoteBays } = await import('../page/play-hud/emote-wheel.ts')
const { serve } = await import('./kit.mjs')

const failures = []
const check = async (what, fn) => { try { await fn(); console.log(`  ok   ${what}`) } catch (e) { failures.push(what); console.log(`  FAIL ${what}: ${e.message}`) } }
learnEmotes([{ name: 'Wave', duration: 0.53 }, { name: 'Shrug', duration: 0.1 }, { name: 'Hit Reaction Armed', duration: 0.9 }])

/** Someone standing still on the ground, their keys in `held`. */
const standing = (opts = {}) => {
  const ID = 7, held = new Set(), from = [], modes = [], stick = [0, 0]
  const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: 0 }
  const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input: { held: (k) => held.has(k), turn: () => [0, 0], stick, push: (m) => { modes.push(m); return () => {} } }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from, draw() {} }, seed: 1, ...opts })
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
  return { me, held, stick, frame, press: (code) => modes.findLast((m) => m.name === 'afoot').key(code, {}) }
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
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
await check('one played through is over', async () => {
  const who = standing()
  who.me.emote('shrug')
  who.frame()
  assert.equal(who.me.emoting?.name, 'shrug')
  // (`shrug` is also a move of the cell figure, over a second long. The clip is what is drawn, so its length counts.)
  await wait(120)
  assert.equal(who.frame().moveName, undefined)
  assert.equal(who.me.emoting, null)
})
// An emote starts only when standing: asked while the player is walking, it is refused at once, not started and dropped.
await check('nobody starts one while asking to walk, run off a thumb stick or crouch', () => {
  for (const [what, does] of Object.entries({ 'walking': (w) => w.held.add('KeyW'), 'sidestepping': (w) => w.held.add('KeyA'), 'a thumb stick': (w) => { w.stick[1] = -1 }, 'crouching': (w) => w.held.add('KeyC') })) {
    const who = standing()
    assert.equal(who.me.canEmote, true, what)
    does(who)
    assert.equal(who.me.canEmote, false, what)
    assert.equal(who.me.emote('wave'), false, what)
    assert.equal(who.me.emoting, null, what)
  }
})
await check("a rule's one-shot played through frees the body, and does not come back after an emote", async () => {
  const who = standing()
  who.me.limbs = { move: { n: 1, name: 'shrug' } }
  who.frame()
  assert.equal(who.me.canEmote, false)
  await wait(120)
  who.frame()
  assert.equal(who.me.canEmote, true, 'the wheel is free again')
  assert.equal(who.frame().moveName, undefined)
  assert.equal(who.me.emote('wave'), true)
  assert.equal(who.frame().moveName, 'wave')
  who.me.emote(null)
  const after = who.frame()
  assert.equal(after.moveName, undefined, 'the spent move is not played again')
  assert.notEqual(after.move?.move, NAMED.shrug)
  // The same move told again is the same one; a new one is a new one.
  who.me.limbs = { move: { n: 1, name: 'shrug' } }
  assert.equal(who.me.canEmote, true)
  who.me.limbs = { move: { n: 2, name: 'shrug' } }
  assert.equal(who.me.canEmote, false)
  assert.equal(who.frame().moveName, 'shrug')
  await wait(120)
  who.frame()
  // Taken away and set again, a rule numbers it from one again (world.mjs `limbs`): it plays.
  who.me.limbs = {}
  who.frame()
  who.me.limbs = { move: { n: 2, name: 'shrug' } }
  assert.equal(who.me.canEmote, false, 'set again after null')
  assert.equal(who.frame().moveName, 'shrug')
})
// `hit` is a move of the cell figure (0.6 s) and a canonical key of a longer clip, which is what is drawn.
await check("a rule's one-shot lasts as long as the clip its name plays, by canonical key too", async () => {
  const who = standing()
  who.me.limbs = { move: { n: 1, name: 'hit' } }
  who.frame()
  await wait(700)
  assert.equal(who.frame().moveName, 'hit', 'still playing')
  assert.equal(who.me.canEmote, false)
  await wait(300)
  who.frame()
  assert.equal(who.me.canEmote, true)
})
await check('death ends it at once and none starts until the player is back', () => {
  let dead = false
  const who = standing({ dead: () => dead })
  assert.equal(who.me.emote('wave'), true)
  who.frame()
  dead = true
  assert.equal(who.me.canEmote, false)
  assert.equal(who.me.emote('wave'), false)
  assert.notEqual(who.frame().moveName, 'wave')
  assert.equal(who.me.emoting, null)
  dead = false
  assert.equal(who.me.emote('wave'), true)
})
await check('a name is read once: trimmed, lower case, and refused when long', () => {
  assert.equal(moveName('  WaVe\t'), 'wave')
  assert.equal(moveName(' '.repeat(2048) + 'wave'), null)
  assert.equal(moveName('w'.repeat(41)), null)
  assert.equal(moveName(7), null)
  assert.equal(moveOf(' '.repeat(2048) + 'wave'), null)
  assert.equal(moveOf('  WaVe '), NAMED.wave)
})
// scripts/packages.mjs ships a file the server opens only where its whole name is written out.
await check('the world names every donor pack in full', async () => {
  const { sfDonorSkins, sfPackedRoster } = await import('../page/sf-resident-roster.ts')
  const engine = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
  const packed = sfPackedRoster(JSON.parse(engine('sf/characters/manifest.json'))), source = engine('world.mjs')
  for (const slug of sfDonorSkins(packed.residents, new Set(packed.specialists))) assert.ok(source.includes(`new URL('./sf/characters/${slug}.chr', import.meta.url)`), slug)
})
await check('the first eight have a bay each, the rest share', () => {
  const named = (n) => Array.from({ length: n }, (_, i) => ({ name: `e${i}`, label: `E${i}` }))
  assert.deepEqual(emoteBays(named(1)).map((b) => b.length), [1, 0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(emoteBays(named(10)).map((b) => b.map((e) => e.name).join()), ['e0,e8', 'e1,e9', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'])
})

const server = await serve('/dev/null', ['--world', join(mkdtempSync(join(tmpdir(), 'engine-emotes-')), 'world.log')])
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
  /** Says where iris is, as her page does (each telling numbered in the order it was said), and gives what the others are told of her next. */
  let said = 1000
  const here = async (emote, seq = ++said) => {
    said = Math.max(said, seq)
    told.delete('iris')
    await post('here', { by: 'iris', name: 'Iris', at: [700, 180, 4040], yaw: 0, seq, ...(emote ? { emote } : {}) })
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
    assert.equal((await here({ n: 42, name: 'wave' }))?.name, 'wave')
  })
  // Each telling is its own request, so one can overtake another.
  await check('a telling that comes late neither ends a newer emote nor starts an old one', async () => {
    const wave = { n: 50, name: 'wave' }
    assert.equal((await here(wave, 2001))?.name, 'wave')
    assert.equal((await here(undefined, 2000))?.name, 'wave', 'an idle said before the wave')
    assert.equal((await here(wave, 2002))?.name, 'wave')
    assert.equal((await here(wave, 2003))?.name, 'wave')
    assert.equal(await here(undefined, 2005), undefined)
    assert.equal(await here(wave, 2004), undefined, 'a wave said before it was over')
  })
  await check('a page may ask for the wheel\'s emotes and nothing else', async () => {
    // Each bad one comes after a good one, so "nothing is told" is this one being refused and not emotes not working.
    let n = 100
    const refused = async (emote, what) => {
      assert.equal((await here({ n: ++n, name: 'wave' }))?.name, 'wave', `before ${what}`)
      assert.equal(await here(emote), undefined, what)
    }
    for (const name of ['cartwheel', 'car_pull', 'sit', 'sitting idle', 'get up prone', 'constructor', '__proto__', '<b>', 'w'.repeat(500)]) await refused({ n: ++n, name }, name)
    for (const emote of [{ n: 'x', name: 'wave' }, { n: 1.5, name: 'wave' }, { n: ++n, name: 7 }, 'wave', [1]]) await refused(emote, JSON.stringify(emote))
  })
  await check('a rule may ask for a clip of the donor pack by name, and is told of a name there is not', async () => {
    await post('join', { by: 'wren', at: [700, 4011] })
    await post('ask', { by: 'tester', rule: { id: 'mime', name: 'A mime', source: `
on('start', (world) => { world.actor('mime', { name: 'Mime', at: [708, 4010] }) })
on('said', (world, e) => {
  if (e.text.startsWith('you ')) world.person('iris', { move: e.text.slice(4) })
  else world.actor('mime', { move: e.text === 'padded' ? ' '.repeat(2048) + 'wave' : e.text === 'spaced' ? '  WaVe\\t ' : e.text })
})` } })
    const until = async (what, ask) => { for (const end = Date.now() + 8000; Date.now() < end; await wait(50)) { const v = await ask(); if (v) return v } throw new Error(`never: ${what}`) }
    const ruleError = async () => (await (await fetch(`${server.url}/world/rules`)).json()).find((r) => r.id === 'mime')?.error ?? ''
    await until('the mime is there', () => told.get('mime/mime'))
    await post('say', { by: 'wren', text: 'padded' })
    await until('the padded name is refused', async () => /not a move with a name/.test(await ruleError()))
    assert.equal(told.get('mime/mime').move, undefined, 'and is not passed on')
    await post('say', { by: 'wren', text: 'spaced' })
    await until('it waves', () => told.get('mime/mime').move?.name === 'wave')
    // Every donor that can lend a clip has names a rule may use, not only the player's pack.
    for (const name of ['Vault Low Cover', 'Sitting Idle', 'Texting While Standing']) {
      await post('say', { by: 'wren', text: name })
      await until(`it does ${name}`, () => told.get('mime/mime').move?.name === name.toLowerCase())
    }
    await post('say', { by: 'wren', text: 'cartwheel' })
    await until('the rule is told', async () => /"cartwheel" is not a move with a name/.test(await ruleError()))
  })
  await check("the others see an emote after a rule's one-shot, and not that one-shot again after it", async () => {
    await here()
    await post('say', { by: 'wren', text: 'you shrug' })
    for (const end = Date.now() + 8000; (await here())?.name !== 'shrug'; await wait(100)) assert.ok(Date.now() < end, 'she never shrugged')
    await wait(1600)
    assert.equal((await here({ n: 500, name: 'wave' }))?.name, 'wave')
    assert.equal(await here(), undefined)
  })
  void reader.cancel()
} finally { server.stop() }
console.log(failures.length ? `\nemotes: ${failures.length} failed` : '\nemotes: every check passed')
process.exit(failures.length ? 1 : 0)
