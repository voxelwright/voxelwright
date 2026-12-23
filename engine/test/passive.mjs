// Passive mode in a shared city (#2447): players hurt each other everywhere and always, unless one of them is passive. The
// judge by itself (rules/passive.mjs), by a table and by seeded sequences; whose doing a blow is (rules/harm.mjs); then
// a real server: a blast, a car, a car set off, a fight that nobody ducks out of, and a stranger's asks. No browser.
//
//   node test/passive.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { passiveAnswer } from '../page/link.ts'
import { PASSIVE_WORDS, passiveSwitch, passiveTag } from '../page/passive.ts'
import { harm } from '../rules/harm.mjs'
import { ENDS, FIGHT, FRESH, FRESH_AGAIN, passives } from '../rules/passive.mjs'
import { DENT, ROUND, WAVE } from '../rules/shots.mjs'
import { BLOW, HERE } from '../serve/protocol.mjs'
import { serve } from './kit.mjs'

// ── The rules, by a table ──
{
  const j = passives()
  let t = 1e6
  const rows = [
    ['two who are nothing special', 'ada', 'bram', true],
    ['oneself, always', 'ada', 'ada', true],
    ['somebody nobody can name', null, 'bram', true],
  ]
  for (const [what, a, b, can] of rows) assert.equal(j.mayHurt(a, b, t), can, what)
  assert.deepEqual(j.ask('bram', true, t), { passive: true }, 'nobody fought: at once')
  for (const [what, a, b, can] of [
    ['nobody hurts a passive player', 'ada', 'bram', false], ['nor does a passive player hurt anyone', 'bram', 'ada', false],
    ['nor what nobody can name', null, 'bram', false], ['but their own doing does', 'bram', 'bram', true], ['the others go on as before', 'ada', 'cleo', true],
  ]) assert.equal(j.mayHurt(a, b, t), can, what)
  assert.deepEqual(j.ask('bram', false, t), { passive: true, ends: ENDS / 1000 }, 'left, it ends a little later')
  assert.deepEqual(j.ask('bram', false, t + 4000), { passive: true, ends: 6 }, 'and asking twice does not put that off')
  assert.equal(j.mayHurt('ada', 'bram', t + ENDS - 1), false)
  assert.equal(j.mayHurt('bram', 'ada', t + ENDS - 1), false, 'nor do they hurt anyone until it has ended')
  assert.equal(j.mayHurt('ada', 'bram', t + ENDS), true)
  assert.deepEqual(j.sweep(t + ENDS), ['bram'])
  t += 60_000
  // A fight, and no ducking out of it.
  j.hurt('ada', 'bram', t)
  for (const who of ['ada', 'bram']) assert.deepEqual(j.ask(who, true, t + 18_000), { passive: false, wait: 12 }, `${who} waits`)
  j.left('bram'); j.arrived('bram', t + 19_000); j.sweep(t + 19_000)
  assert.deepEqual(j.ask('bram', true, t + 20_000), { passive: false, wait: 10 }, 'having left and come back changes nothing')
  assert.equal(j.mayHurt('ada', 'bram', t + 19_001), true, 'nor is whoever comes back into a fight someone new')
  assert.deepEqual(j.ask('bram', true, t + FIGHT), { passive: true })
  // Someone who leaves it and thinks better of it.
  j.ask('bram', false, t + FIGHT); assert.deepEqual(j.ask('bram', true, t + FIGHT + 3000), { passive: true })
  assert.equal(j.mayHurt('ada', 'bram', t + FIGHT + ENDS * 2), false)
  // New here, or back from the hospital.
  t += 200_000
  j.arrived('dora', t)
  assert.equal(j.mayHurt('ada', 'dora', t + FRESH - 1), false); assert.equal(j.mayHurt('ada', 'dora', t + FRESH), true)
  assert.equal(j.mayHurt('dora', 'ada', t), true, 'someone new may fight')
  t += 60_000
  j.arrived('dora', t); j.hurt('dora', 'ada', t + 100)
  assert.equal(j.mayHurt('ada', 'dora', t + 101), true, 'and is nobody new from then on')
  j.arrived('dora', t + 200, true)
  assert.equal(j.mayHurt('ada', 'dora', t + 201), true, 'nor again so soon, whatever their page says')
  j.arrived('dora', t + FRESH_AGAIN, true)
  assert.equal(j.mayHurt('ada', 'dora', t + FRESH_AGAIN + 1), false, 'back from the hospital they are')
}
// ── And by long seeded sequences, against the rules said another way ──
for (let seed = 1; seed <= 40; seed++) {
  let s = seed * 2654435761 >>> 0
  const dice = (n) => { s = Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9 >>> 0; return s % n }
  const j = passives(), who = ['a', 'b', 'c'], fought = {}, on = {}, ends = {}
  let t = 1e7
  for (let i = 0; i < 600; i++) {
    t += dice(6000)
    const x = who[dice(3)], y = who[dice(3)]
    const passive = (p) => !!on[p] && !(t >= (ends[p] ?? Infinity))
    for (const p of who) if (on[p] && !passive(p)) { on[p] = false; delete ends[p] }
    switch (dice(5)) {
      case 0: { const was = passive(x), r = j.ask(x, true, t), soon = t - (fought[x] ?? -Infinity) < FIGHT; assert.equal(r.passive, was || !soon); assert.equal(!!r.wait, !r.passive); if (r.passive) { on[x] = true; delete ends[x] } break }
      case 1: { const r = j.ask(x, false, t); if (passive(x)) ends[x] ??= t + ENDS; assert.equal(r.passive, passive(x)); break }
      case 2: j.left(x); on[x] = false; delete ends[x]; break
      case 3: j.sweep(t); break
      default: if (j.mayHurt(x, y, t)) { assert.ok(x === y || (!passive(x) && !passive(y)), `seed ${seed}: a blow through passive mode`); j.hurt(x, y, t); if (x !== y) fought[x] = fought[y] = t } else assert.ok(passive(x) || passive(y), `seed ${seed}: a blow held back between two who are not passive`)
    }
    for (const p of who) assert.equal(j.isPassive(p, t), passive(p), `seed ${seed}, step ${i}`)
  }
}

// ── Whose doing it is ──
{
  const told = [], spare = new Map(), folk = new Map(['ada', 'bram', 'cleo'].map((by) => [by, { by, name: by, at: [0, 0, 0] }])), seats = new Map()
  const alive = new Map([['car', { body: 5, size: [40, 16, 20], pose: { at: [100, 8, 0], rot: [0, 0, 0, 1] } }], ['van', { body: 6, size: [40, 16, 20], pose: { at: [400, 8, 0], rot: [0, 0, 0, 1] } }]])
  const h = harm({ core: () => ({ living_spare: (id, how) => { spare.set(id, how) } }), folk, alive, driver: (id) => seats.get(id) ?? null, ghostOf: (by) => ({ ada: 1, bram: 2, cleo: 3 })[by], tell: (p) => told.push(p.by) })
  let t = 5e6
  seats.set('car', 'bram')
  assert.deepEqual(h.ask({ by: 'bram', on: true }, t), { passive: true })
  assert.equal(spare.get(5), 1, 'the car a passive player drives is let through by all that moves')
  assert.equal(spare.get(2), 1, 'and they are, on foot, by cars')
  assert.equal(spare.get(6), undefined); assert.ok(told.includes('bram'), 'everyone is told')
  // One row for each thing that hurts.
  h.did('ada', [100, 0, 0], 12, t)
  const loose = h.whose([140, 0, 30], t + 9000)
  for (const [what, by] of [['a blast of hers', 'ada'], ['a piece that her blast brought down', loose], ['a piece nobody knows the maker of', h.whose([9000, 0, 0], t)], ['her car', (seats.set('van', 'ada'), h.ownerOf('van', t))], ['her car after she jumped out', (h.step(t), seats.delete('van'), h.ownerOf('van', t + 4000))]]) assert.equal(h.strikes(by, 'bram', t), false, `${what} does not hurt a passive player`)
  assert.equal(loose, 'ada')
  assert.equal(h.strikes('ada', 'cleo', t), true, 'and does hurt another')
  assert.equal(h.may(false, 'bram', t), true, "a rule's own doing is no player's")
  seats.set('van', 'cleo')
  assert.equal(h.reaches('ada', [DENT, 'car', 100, 8, 0, 0, 1, 0, 38, 2400], t), false, 'no dent in the car they drive')
  assert.equal(h.reaches('ada', [DENT, 'van', 400, 8, 0, 0, 1, 0, 38, 2400], t), true, 'one in any other')
  assert.equal(h.reaches('bram', [DENT, 'van', 400, 8, 0, 0, 1, 0, 38, 2400], t), false, 'nor one from them in a car someone drives')
  assert.equal(h.reaches('bram', [ROUND, 1, 200, 8, 0, 1, 0, 0, 300, 0], t), false, 'nor a round of theirs at it')
  assert.equal(h.reaches('bram', [ROUND, 1, 200, 8, 0, 0, 0, 1, 300, 0], t), true, 'which goes where it likes otherwise')
  assert.equal(h.reaches('bram', [WAVE, 400, 8, 0, 40, 8, 24], t), false)
  // What a passive player brought down marks no car somebody drives; what anyone else did, does; and it starts no fight.
  h.did('bram', [400, 8, 60], 12, t + 10)
  assert.equal(h.marks('van', [400, 20, 0], t + 5000), false, 'a piece from a passive player\'s blast leaves no mark on a car in use')
  seats.delete('van'); assert.equal(h.marks('van', [400, 20, 0], t + 5000), true, 'and one on a car nobody drives')
  seats.set('van', 'cleo'); h.did('ada', [400, 8, 10], 12, t + 6000)
  assert.equal(h.marks('van', [400, 20, 0], t + 7000), true, 'nor spares it from what another brought down')
  assert.equal(h.judge.isPassive('bram', t + 7000), true)
  seats.set('car', 'cleo'); h.step(t)
  assert.equal(spare.get(5), 2, 'a car they are only a passenger of is a car like any other, once clear of what it stands in')
  seats.set('car', 'bram'); h.step(t); assert.equal(spare.get(5), 1)
  // Shunted on, a parked car is the doing of whoever ran into it.
  alive.set('parked', { body: 7, size: [40, 16, 20], pose: { at: [0, 8, 500], rot: [0, 0, 0, 1] } })
  seats.set('van', 'ada'); h.met('van', 'parked', t)
  assert.equal(h.ownerOf('parked', t + 1000), 'ada')
  assert.equal(h.ask({ by: 'nobody', on: true }, t).status, 409)
  assert.deepEqual(h.ask({ by: 'cleo', on: true }, t), { passive: false, wait: FIGHT / 1000 }, 'the one she hurt waits')
}
// What a server sends is a stranger's word too.
for (const v of [null, 7, 'x', [], {}, { passive: 1 }, { wait: 4 }]) assert.equal(passiveAnswer(v), null)
assert.deepEqual(passiveAnswer({ passive: true, ends: 1e9, wait: -4, more: 'x' }), { passive: true })

// ── The page's switch, against the judge and a clock of its own ──
{
  let t = 1e6, live = true, old = false, asks = 0, known = 0
  const kept = new Map(), said = [], judge = { it: passives() }
  const prefs = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) }
  const page = () => passiveSwitch({ live: () => live, say: (line) => said.push(line), known: () => known++, prefs, now: () => t, ask: async (what) => {
    asks++
    return old ? null : passiveAnswer(what === 'back' ? { passive: judge.it.isPassive('ada', t) } : judge.it.ask('ada', what === 'on', t))
  } })
  /** A page's frames for `ms`, a tenth of a second apart. */
  const run = async (s, ms) => { for (const end = t + ms; t < end; t += 100) { s.step(); await null; await null; await null } }
  let s = page()
  assert.equal(known, 0, 'no row before the server is known to have it')
  await run(s, 500)
  assert.deepEqual([known, s.state, said.length, passiveTag(s)], [1, 'off', 0, 'Off'], 'it is found out without a word')
  judge.it.hurt('bram', 'ada', t)
  const fought = t
  s.set(true); await run(s, 300)
  assert.deepEqual([s.state, s.passive, said.at(-1)], ['waiting', false, PASSIVE_WORDS.fight(30)], 'just in a fight: why, and how long')
  t = fought + 18_000
  assert.equal(passiveTag(s), 'In 12 s')
  await run(s, 13_000)
  assert.deepEqual([s.state, s.passive, said.at(-1), said.length], ['on', true, PASSIVE_WORDS.on, 2], 'and it comes on by itself when that is over, saying so once')
  await run(s, 20_000)
  assert.equal(said.length, 2, 'asking again is silent')
  // A server that started again knows nobody: they are passive again within seconds.
  judge.it = passives(); await run(s, 6000)
  assert.ok(judge.it.isPassive('ada', t) && s.passive && said.length === 2)
  // Another visit: it was kept.
  s = page(); await run(s, 300)
  assert.deepEqual([s.state, kept.size], ['on', 1])
  s.set(false); await run(s, 300)
  assert.deepEqual([s.state, s.passive, said.at(-1), kept.size], ['ending', true, PASSIVE_WORDS.ending(10), 0])
  await run(s, 11_000)
  assert.deepEqual([s.state, s.passive, said.at(-1)], ['off', false, PASSIVE_WORDS.over])
  // Changed their mind while waiting: nothing comes on later.
  judge.it.hurt('ada', 'bram', t); s.set(true); await run(s, 300); s.set(false); await run(s, 40_000)
  assert.deepEqual([s.state, judge.it.isPassive('ada', t)], ['off', false])
  // A server that does not know of it: no row, and it is not pestered.
  old = true; asks = 0; known = 0; s = page(); await run(s, 600_000)
  assert.ok(known === 0 && asks < 12, `an old server is asked ${asks} times in ten minutes`)
  live = false; asks = 0; await run(s, 60_000); assert.equal(asks, 0, 'nor is one that is gone')
}

// ── A real server ──
const dir = mkdtempSync(join(tmpdir(), 'passive-'))
const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
try {
  const post = (path, body) => fetch(`${server.url}/world/${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) })
  const ask = (body) => post('ask', body).then(async (r) => { if (!r.ok) console.log(`  ask: ${r.status} ${(await r.text()).slice(0, 200)}`); return r.status }), passive = async (body) => { const r = await post('passive', body); return r.ok ? r.json() : r.status }
  const until = async (f, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(40)) if (await f()) return true; return false }
  // Everyone's page: says where its eye is ten times a second, and hears what the world says.
  const EYE = 16.5, at = new Map(), seen = new Map(), blows = []
  const saying = setInterval(() => { for (const [by, p] of at) void post('here', { by, name: by, at: [p[0], p[1] + EYE, p[2]], yaw: 0 }).catch(() => {}) }, 100)
  const reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  void (async () => {
    let held = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      held = Buffer.concat([held, value])
      let o = 0
      while (held.length - o >= 12 && held.length - o >= 12 + held.readUInt32LE(o + 8)) {
        const kind = held.readUInt32LE(o), size = held.readUInt32LE(o + 8), said = () => JSON.parse(held.subarray(o + 12, o + 12 + size).toString())
        if (kind === HERE) { const p = said(); if (p.gone) seen.delete(p.by); else seen.set(p.by, p) }
        if (kind === BLOW) blows.push(said())
        o += 12 + size
      }
      held = held.subarray(o)
    }
  })().catch(() => {})
  try {
    const struck = (by, from = 0) => blows.slice(from).filter((b) => b.by === by)
    const hurts = async (by, act) => { const from = blows.length; await act(); await until(() => struck(by, from).length, 1500); return struck(by, from).length > 0 }
    // High over the ground, where nothing is broken by it: two who stand near each other, and a third.
    at.set('ada', [0, 1200, 0]); at.set('bram', [70, 1200, 0]); at.set('cleo', [70, 1200, 24])
    const boom = (by = 'ada', x = 72) => ask({ as: { things: 4, cells: 1e6, at: at.get(by), reach: 1200 }, by, blast: [x, 1208, 10], radius: 12 })
    assert.ok(await until(() => ['ada', 'bram', 'cleo'].every((by) => seen.has(by))), 'everyone is there')
    // (Counted from when the world is known to have heard them: on a busy machine that is well after they were told.)
    const joined = Date.now()
    // New here, they are safe for five seconds.
    assert.equal(await hurts('bram', boom), false, 'nobody hurts someone who has only just come')
    // A stranger's asks.
    for (const bad of ['', 'x', '[]', '7', 'null', {}, { by: 'bram' }, { by: 'bram', on: 1 }, { by: 'bram', on: 'true' }, { by: 'bram', on: true, back: true }, { by: 'bram', back: false }, { by: '', on: true }, { by: 7, on: true }, { by: 'town/actor', on: true }, { by: 'bram', on: true, more: 'x'.repeat(4000) }]) assert.equal(await passive(bad), 400, JSON.stringify(bad)?.slice(0, 60))
    for (const by of ['nobody', 'x'.repeat(99), '__proto__']) assert.equal(await passive({ by, on: true }), 409)
    assert.equal(seen.get('bram').passive, undefined, 'none of which made anyone passive')
    await wait(Math.max(0, joined + FRESH + 700 - Date.now()))
    // Passive: the same blast puts Cleo down and leaves Bram on his feet.
    assert.deepEqual(await passive({ by: 'bram', on: true }), { passive: true })
    assert.ok(await until(() => seen.get('bram').passive === 1), 'everyone is told')
    const from = blows.length, fought = Date.now()
    assert.equal(await boom(), 202)
    assert.ok(await until(() => struck('cleo', from).some((b) => b.down)), 'the blast puts the one beside him down')
    await wait(300)
    assert.equal(struck('bram', from).length, 0, 'and gives a passive player no blow')
    assert.ok(!seen.get('bram').down && seen.get('cleo').down)
    assert.equal(await hurts('cleo', () => boom('bram')), false, 'nor does his own reach anyone')
    // Ada hurt someone: no ducking out of it, by asking, or by leaving and coming back.
    const no = await passive({ by: 'ada', on: true })
    assert.equal(no.passive, false); assert.ok(no.wait > 25 && no.wait <= 30, `she waits ${no.wait} s`)
    assert.equal((await passive({ by: 'cleo', on: true })).passive, false)

    // Cars, in the middle of a straight and empty street.
    const rows = (x0, x1, y0, y1, z0, z1, kind) => { const r = []; for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) r.push([x0, x1, y, z, kind]); return r }
    const over = async (x, z = 36) => (await (await fetch(`${server.url}/world/look?x=${x}&y=1000&z=${z}&dx=0&dy=-1&dz=0`)).json()).at[1] + 1
    const HERS = 40, HIS = 240, MIDST = 130
    const foot = (x, z) => ({ at: [x, 0, z], reach: 4, steers: x > 12, drives: true })
    const motor = { front: 0, grip: 1.3, power: 90, top: 70, steer: 0.5, hover: 0, lift: 0, upright: 1, turns: 0, jump: 0, tough: 1000, feet: [foot(3, 2), foot(20, 2), foot(3, 9), foot(20, 9)] }
    const car = async (id, by, x, y = 0) => ask({ by, edit: [1, 96, ...rows(x, x + 24, (y = 3 + Math.max(await over(x), await over(x + 23))), y + 8, 30, 42, 12).flat()], release: [x, y, 30], thing: { id, name: id, at: [x + 12, y, 36], size: [24, 8, 12], facing: 'north', controls: { scheme: 'drive', motor } } })
    const things = async () => { const r = await (await fetch(`${server.url}/world/things`)).json(); return r.things ?? r }
    const record = async (id) => (await things()).find((t) => t.id === id), dents = async (id) => (await record(id))?.controls?.damage?.impacts?.length ?? 0
    assert.deepEqual([await car('hers', 'ada', HERS), await car('his', 'bram', HIS)], [202, 202])
    assert.ok(await until(async () => (await record('hers')) && (await record('his'))), 'two cars stand there')
    at.set('ada', [HERS + 12, await over(HERS + 12), 48]); at.set('bram', [HIS + 12, await over(HIS + 12), 48]); await wait(400)
    assert.equal((await post('drive', { by: 'ada', id: 'hers', on: true })).status, 202)
    assert.equal((await post('drive', { by: 'bram', id: 'his', on: true })).status, 202)
    await wait(400)
    // His car takes no dent, tyre or blast of hers; a car of nobody's does.
    const dent = (by, id, p) => ask({ as: { things: 4, cells: 1e6, at: at.get(by), reach: 1200 }, by, shots: [[DENT, id, p[0], p[1] + 1, p[2], 0, 1, 0, 38, 2400]] })
    const inHis = () => seen.get('bram').at
    assert.equal(await dent('ada', 'his', inHis()), 202)
    await wait(700)
    assert.equal(await dents('his'), 0, 'no dent in the car a passive player drives')
    // He leaves it: over in ten seconds, everyone told so meanwhile, and the same shot then dents.
    const left = Date.now()
    assert.deepEqual(await passive({ by: 'bram', on: false }), { passive: true, ends: ENDS / 1000 })
    assert.ok(await until(() => seen.get('bram').passive === 2), 'everyone is told that it ends')
    assert.ok(await until(() => seen.get('bram').passive === undefined, ENDS + 3000), 'and that it has')
    assert.ok(Date.now() - left > ENDS - 200, `not before its time (${Date.now() - left} ms)`)
    assert.equal(await dent('ada', 'his', inHis()), 202)
    assert.ok(await until(async () => (await dents('his')) === 1), 'then she dents it')
    assert.equal((await passive({ by: 'bram', on: true })).passive, false, 'and he has to wait like anyone')

    // On foot in the way of a car: Cleo passive is driven through, and not passive is run over.
    assert.equal((await post('drive', { by: 'bram', id: 'his', on: false })).status, 202)
    at.set('bram', [HIS, await over(HIS), 56])
    await wait(Math.max(0, fought + FIGHT + 1500 - Date.now()))
    // A page that says it comes from the hospital is new here again for five seconds.
    assert.deepEqual(await passive({ by: 'cleo', back: true }), { passive: false })
    assert.equal(await hurts('cleo', boom), false, 'nobody waits for her at the hospital door')
    assert.deepEqual(await passive({ by: 'cleo', on: true }), { passive: true }, 'thirty seconds after the fight she may')
    at.set('cleo', [MIDST, await over(MIDST), 36]); await wait(500)
    const drive = async (to, go) => { const been = []; for (const end = Date.now() + 9000; Date.now() < end; await wait(120)) { await post('drive', { by: 'ada', id: 'hers', go }); const p = seen.get('ada').at; been.push(p[0]); if (go > 0 ? p[0] > to : p[0] < to) return been } return been }
    let n = blows.length
    const way = await drive(MIDST + 30, 1)
    assert.ok(way.at(-1) > MIDST + 30, `she drives through where Cleo stands (${way.map(Math.round)})`)
    assert.equal(struck('cleo', n).length, 0, 'a passive player is not hit by a car')
    assert.equal((await passive({ by: 'cleo', on: false })).ends, 10)
    // Back to where she began, slowly, with Cleo out of the way.
    at.set('cleo', [MIDST, await over(MIDST), 60])
    await drive(MIDST - 60, -1)
    assert.ok(await until(() => seen.get('cleo').passive === undefined, ENDS + 1000))
    at.set('cleo', [MIDST, await over(MIDST), 36]); await wait(500)
    n = blows.length
    const back = await drive(MIDST + 30, 1)
    assert.ok(await until(() => struck('cleo', n).length > 0, 1500), `and is, when they are not passive (${back.map(Math.round)})`)
    // Leaving the world and coming back does not undo a fight.
    const gone = at.get('cleo'); at.delete('cleo')
    assert.ok(await until(async () => (await passive({ by: 'cleo', back: true })) === 409, 9000), 'Cleo leaves'); seen.delete('cleo')
    at.set('cleo', gone)
    assert.ok(await until(() => seen.has('cleo')), 'and comes back')
    const still = await passive({ by: 'cleo', on: true })
    assert.equal(still.passive, false, 'still in the fight she left'); assert.ok(still.wait >= 5 && still.wait <= 28, `${still.wait} s of it`)
    // A page from before this asks nothing and is told one word more; a server from before this knows no such ask.
    assert.equal(Object.keys(seen.get('ada')).includes('passive'), false, 'nobody who never asked is told of as anything new')
  } finally { clearInterval(saying); void reader.cancel().catch(() => {}) }
} finally { server.stop(); rmSync(dir, { recursive: true, force: true }) }
console.log('passive: ok')
