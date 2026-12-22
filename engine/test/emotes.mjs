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
const { learnClips, moveName, moveOf, NAMED } = await import('../page/moves.ts')
const { playClock } = await import('../page/play-clock.ts')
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
await check('one sat down on a seat is drawn on it, the body where it was, and is back over its feet after getting up', async () => {
  const who = standing(), stood = [...who.frame().at], seat = [stood[0] + 2, stood[1], stood[2] + 6], near = who.me.back
  assert.equal(who.me.sit(seat, 1), true)
  who.frame()
  assert.ok(Math.abs(who.frame().at[2] - stood[2]) < 1, 'not at one stroke')
  for (let i = 0; i < 12; i++) { await wait(50); who.frame() }
  const on = who.frame()
  assert.equal(on.moveName, 'sit')
  assert.deepEqual(on.at.map((v) => Math.round(v * 10) / 10), seat.map((v) => Math.round(v * 10) / 10))
  assert.ok(Math.abs(on.yaw - 1) < 1e-3, `it faces ${on.yaw}`)
  assert.deepEqual(who.me.feet.at.map(Math.round), stood.map(Math.round), 'the body stays')
  for (let i = 0; i < 240; i++) who.frame()
  assert.ok(who.me.back - near > 20, `the eye behind has drawn back to have the seat in the picture (from ${near} to ${who.me.back})`)
  who.me.emote(null)
  for (let i = 0; i < 12; i++) { await wait(50); who.frame() }
  for (let i = 0; i < 240; i++) who.frame()
  assert.ok(Math.abs(who.me.back - near) < 0.5, 'and comes in again')
  assert.deepEqual(who.frame().at, stood)
  who.held.add('KeyW')
  assert.equal(who.me.sit(seat, 1), false, 'nobody is sat down walking')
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
  // Taken away and set again, the same number and name: it plays.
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
// Paused by a solo player's menu, the page's play clock stands: the rule's one-shot is not over, whatever the world's own
// clock says. The page says which of the rule's moves it has played through, and the world goes by that (below).
await check("the page says which rule's one-shot it has played through, by its own clock, pause and all", async () => {
  const who = standing()
  who.me.limbs = { move: { n: 41, name: 'shrug' } }
  who.frame()
  playClock.hold(true, performance.now())
  try {
    await wait(150)
    who.frame()
    assert.equal(who.me.canEmote, false, 'paused, it has not been played')
  } finally { playClock.hold(false, performance.now()) }
  await wait(150)
  who.frame()
  assert.equal(who.me.emote('wave'), true)
  assert.equal(who.me.emoting.over, 41)
})
await check('a move whose length is not known holds the wheel a few seconds, and is timed from its start when the length comes', async () => {
  const who = standing()
  who.me.limbs = { move: { n: 61, name: 'sitting idle' } }
  who.frame()
  assert.equal(who.me.canEmote, false)
  await wait(4300)
  who.frame()
  assert.equal(who.me.canEmote, true, 'the wheel is not held for ever')
  learnClips([{ name: 'Sitting Idle', duration: 20 }], true)
  const shown = who.frame()
  assert.equal(shown.moveName, 'sitting idle')
  assert.ok(shown.move.t > 4, `timed from the move's start, not from the pack's coming: ${shown.move.t}`)
  assert.equal(who.me.canEmote, false)
})
await check('a clip that comes after the guessed length has passed is not cut', async () => {
  const who = standing()
  who.me.limbs = { move: { n: 71, name: 'hit' } }
  who.frame()
  await wait(1100)
  who.frame()
  assert.equal(who.me.canEmote, true)
  learnClips([{ name: 'Hit Reaction Armed', duration: 2.7 }])
  const shown = who.frame()
  assert.equal(shown.moveName, 'hit')
  assert.ok(shown.move.t > 1, `not begun again: ${shown.move.t}`)
  assert.equal(who.me.canEmote, false)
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
  const told = new Map(), log = [], reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  void (async () => {
    let held = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      held = Buffer.concat([held, value])
      let at = 0
      while (held.length - at >= 12 && held.length - at >= 12 + held.readUInt32LE(at + 8)) {
        const size = held.readUInt32LE(at + 8)
        if (held.readUInt32LE(at) === 5) { const who = JSON.parse(held.subarray(at + 12, at + 12 + size).toString()); told.set(who.by, who); log.push(who) }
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
  /** A telling as it is sent, nothing waited for: the status it was answered with. */
  const tell = async (by, emote, seq) => (await fetch(`${server.url}/world/here`, { method: 'POST', body: JSON.stringify({ by, name: by, at: [700, 180, 4040], yaw: 0, ...(seq === undefined ? {} : { seq }), ...(emote === undefined ? {} : { emote }) }) })).status
  /** Says iris's telling and asserts that nobody hears of it at all. */
  const unheard = async (emote, seq) => {
    told.delete('iris')
    assert.equal(await tell('iris', emote, seq), 202)
    await wait(300)
    assert.equal(told.has('iris'), false, `a telling numbered ${seq} was heard`)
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
    await unheard(undefined, 2000) // an idle said before the wave
    assert.equal((await here(wave, 2002))?.name, 'wave')
    assert.equal((await here(wave, 2003))?.name, 'wave')
    assert.equal(await here(undefined, 2005), undefined)
    await unheard(wave, 2004) // a wave said before it was over
    await unheard(wave, 2005) // and one with the number already heard: the first wins
  })
  await check('a telling with no number shows where its player stands and no emote; one that is not a number of a telling is refused', async () => {
    const wave = { n: 60, name: 'wave' }
    // A page built before the numbering. Unnumbered, a wave, idle and the same wave late once gave wave, idle, wave: now none of it is an emote.
    for (const emote of [wave, undefined, wave]) assert.equal(await tell('una', emote), 202)
    await wait(300)
    assert.equal(told.has('una'), true, 'a page that numbers nothing is seen')
    assert.equal(told.get('una').move, undefined, 'and waves nothing')
    for (const seq of [-1, 1.5, '7', null]) assert.equal(await tell('una', wave, seq), 400, `seq ${seq}`)
    // Their page loaded again, numbering: heard. From then on nothing unnumbered is, so a late one cannot end the wave.
    await tell('una', wave, Date.now())
    await wait(300)
    assert.equal(told.get('una')?.move?.name, 'wave')
    told.delete('una')
    assert.equal(await tell('una', undefined), 202)
    await wait(300)
    assert.equal(told.has('una'), false, 'an unnumbered telling was heard after a numbered one')
  })
  /** What the others were last told `by` is doing. */
  const last = (by) => told.get(by)?.move?.name
  /** Goes on saying idle, numbered by `seq()`, until the others have it so: true if they do within the absence and a little. */
  const comesIdle = async (by, seq) => {
    for (const end = Date.now() + 8000; Date.now() < end; await wait(250)) {
      told.delete(by)
      await tell(by, undefined, seq())
      await wait(100)
      if (told.has(by) && told.get(by).move === undefined) return true
    }
    return false
  }
  await check('no number runs ahead of time, and a bad first one is forgotten after an absence', async () => {
    const wave = { n: 70, name: 'wave' }
    // Heard already: a number far ahead is refused.
    await tell('lee', undefined, Date.now())
    await wait(200)
    told.delete('lee')
    await tell('lee', wave, Number.MAX_SAFE_INTEGER)
    await wait(300)
    assert.equal(told.has('lee'), false, 'a number far ahead was heard')
    // The first heard sets where numbering starts, so it can be the bad one: everything after is refused until it is forgotten.
    await tell('kim', wave, Number.MAX_SAFE_INTEGER)
    await wait(300)
    assert.equal(last('kim'), 'wave')
    await tell('kim', undefined, 0)
    assert.equal(await comesIdle('kim', () => Date.now()), true, 'kim waves for ever')
  })
  await check('a page whose clock was set back is heard again after an absence', async () => {
    const then = Date.now(), wave = { n: 80, name: 'wave' }
    await tell('ray', wave, then)
    await wait(300)
    assert.equal(last('ray'), 'wave')
    assert.equal(await comesIdle('ray', () => Date.now() - 3_600_000), true, 'ray waves for ever')
    await tell('ray', wave, Date.now() - 3_600_000)
    await wait(300)
    assert.equal(last('ray'), 'wave')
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
  const move = e.text.replace(/^you (twice )?/, '')
  if (e.text.startsWith('clock ')) world.clock({ rate: Number(e.text.slice(6)) })
  else if (e.text.startsWith('you twice ')) { world.person('iris', { move: null }); world.person('iris', { move }) }
  else if (e.text.startsWith('you ')) world.person('iris', { move: move === 'stop' ? null : move })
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
  /** Has the rule give iris a one-shot, and gives the number the world told it under. */
  const shrug = async () => {
    await post('say', { by: 'wren', text: 'you stop' })
    for (const end = Date.now() + 8000; (await here()) !== undefined; await wait(100)) assert.ok(Date.now() < end, 'the move never ended')
    await post('say', { by: 'wren', text: 'you shrug' })
    for (const end = Date.now() + 8000; ; await wait(100)) {
      const move = await here()
      // (The rule's own telling may be what answered: the one just said then comes after, and must not be taken for the next.)
      if (move?.name === 'shrug') { await wait(200); return move.n }
      assert.ok(Date.now() < end, 'she never shrugged')
    }
  }
  await check("the others see an emote after a rule's one-shot, and not that one-shot again after it", async () => {
    const over = await shrug()
    assert.equal((await here({ n: 500, name: 'wave', over }))?.name, 'wave')
    assert.equal(await here(), undefined)
  })
  // One owner for "this one-shot is over": the page that plays it, on its own clock.
  await check("a rule's one-shot is over when the page says so, not by the world's clock: paused, then slowed", async () => {
    await shrug()
    await wait(1600)
    assert.equal((await here({ n: 501, name: 'wave' }))?.name, 'shrug', 'a page that is paused has not played it')
    await post('say', { by: 'wren', text: 'clock 0.2' })
    const over = await shrug()
    await wait(1300)
    assert.equal((await here({ n: 502, name: 'wave', over }))?.name, 'wave', 'played through on the page, in slow motion')
    await post('say', { by: 'wren', text: 'clock 1' })
  })
  // The viewer's path (presence.ts): a re-set it hears between two frames is one it cannot take for the last.
  await check('a move cleared and set again in one go starts again for the others', async () => {
    globalThis.location ??= { search: '?name=viewer', hostname: 'localhost', origin: 'http://localhost', href: 'http://localhost/' }
    const { presence } = await import('../page/presence.ts')
    learnClips([{ name: 'Vault Low Cover', duration: 2 }], true)
    const far = { me: 'viewer', here() {}, say() {}, clock: () => Date.now() / 1000 }, from = []
    presence(far, { from }, { line: {}, heard() {} }, () => ({ at: [0, 0, 0], yaw: 0 }), new Set())
    const hear = (word) => async () => {
      const at = log.length
      await post('say', { by: 'wren', text: word })
      for (const end = Date.now() + 8000; !log.slice(at).some((w) => w.by === 'iris' && (word === 'you stop' ? !w.move : w.move?.name === 'vault low cover')); await wait(20)) assert.ok(Date.now() < end, `never told: ${word}`)
      await wait(50)
      for (const w of log.slice(at)) if (w.by === 'iris') far.onhere(w)
    }
    const drawn = () => from[0](null, 0).find((p) => p.name === 'Iris')
    await here()
    await hear('you stop')()
    drawn()
    await hear('you vault low cover')()
    drawn()
    await wait(700)
    await hear('you twice vault low cover')()
    const after = drawn()
    assert.equal(after.moveName, 'vault low cover')
    assert.ok(after.move.t < 0.5, `it kept the old start: ${after.move.t.toFixed(2)} s in`)
  })
  void reader.cancel()
} finally { server.stop() }
console.log(failures.length ? `\nemotes: ${failures.length} failed` : '\nemotes: every check passed')
process.exit(failures.length ? 1 : 0)
