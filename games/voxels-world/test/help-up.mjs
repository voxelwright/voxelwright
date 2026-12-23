// Somebody knocked out in a shared city is helped up by another player (#2447). The world's rule (engine/rules/help.mjs):
// done in three seconds by its own clock, and everything that ends it before; from where whoever lies there can be
// reached; lines that are slow and lose what is told; and how safe they are after. Both pages (places/sf/main/help-up.ts,
// knocked-out.ts) on a stand-in document: the key held, a car that is nearer, the seconds to the hospital that stand
// still. And a real server with three people, one of whom says that they help from far away. No browser, no GPU.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { actTold, DOWN, OUT, WAITS } from '../../../engine/page/act.ts'
import { helping, HELPS, HIGH, NEAR, reaches, SAFE, WELL } from '../../../engine/rules/help.mjs'
import { harm as harms } from '../../../engine/rules/harm.mjs'
import { hits as hitting } from '../../../engine/rules/hits.mjs'
import { FRESH } from '../../../engine/rules/passive.mjs'
import { serve } from '../../../engine/test/kit.mjs'
import { BLOW, HERE } from '../../../engine/serve/protocol.mjs'

const NOW = 1_700_000_000_000, LIES = DOWN | OUT | WAITS
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// ── The rule ──
/** Ada stands at x = 9, Cleo at x = -9, and Bram lies at 0 along z: each tells ten times a second what they do, and the world hears it as it does (world.mjs). */
function world({ solid = () => false } = {}) {
  let t = NOW
  const folk = new Map(), ups = [], home = [], away = new Set(), seats = new Set(), floored = new Set()
  const harm = harms({ core: () => ({}), folk, alive: new Map(), driver: () => null, ghostOf: () => 0, tell: () => {}, home: (by) => home.push(by) })
  const hits = hitting({ folk, solid, honest: (by) => !away.has(by), may: harm.may, strikes: harm.strikes, hurt: (whom) => aid.hurt(whom), woke: (by, now, downed) => { if (aid.woke(by)) harm.helped(by, now); else harm.woke(by, now, downed) } })
  const aid = helping({ folk, solid, honest: (by) => !away.has(by), out: (by) => hits.out(by), floored: (p) => floored.has(p.by) || ((p.act?.f ?? 0) & DOWN) !== 0, seated: (by) => seats.has(by), up: (whom, by) => ups.push({ whom, by, t }) })
  const page = { ada: { at: [9, 0, 0] }, bram: { at: [0, 0, 0], act: { f: LIES } }, cleo: { at: [-9, 0, 0] } }
  const tell = (by) => {
    const p = folk.get(by) ?? folk.set(by, { by, seat: false, yaw: 0 }).get(by), me = page[by]
    p.at = [...me.at]; p.act = actTold(me.act) ?? undefined
    hits.says(by, ((p.act?.f ?? 0) & OUT) !== 0, t); aid.says(p, t)
  }
  const w = {
    folk, ups, home, away, seats, floored, harm, hits, aid, page, tell, get t() { return t },
    /** Goes on for so long. `mute`: whose telling is not heard. */
    goes(ms, mute = []) { for (const end = t + ms; t < end;) { t += 100; for (const by in page) if (!mute.includes(by)) tell(by); harm.step(t); aid.step(t) } },
    helps(by, whom = 'bram') { page[by].act = whom ? { f: 1, h: whom } : undefined },
    get help() { return aid.of('bram').help },
  }
  w.goes(500)
  return w
}
const upBy = (w) => w.ups[0]?.by ?? null
{ // Helped up: in three seconds, not sooner; everyone is told who is at it and since when, and whoever lay there is told until they are up.
  const w = world()
  assert.deepEqual(w.help, {}, 'he can be helped, and nobody is at it'); assert.deepEqual(w.aid.of('ada'), {}, 'of nobody else anything is said')
  w.helps('ada'); w.goes(100); const since = w.t
  assert.deepEqual(w.help, { by: 'ada', since })
  w.goes(HELPS - 100); assert.equal(upBy(w), null, 'not before the three seconds are over')
  w.goes(100); assert.deepEqual(w.ups, [{ whom: 'bram', by: 'ada', t: since + HELPS }])
  assert.deepEqual(w.help, { by: 'ada', since }, 'it is still hers, until he is up')
  w.goes(1100); assert.equal(w.ups.length, 3, 'told again, in case it was lost'); assert.ok(w.ups.every((u) => u.by === 'ada'))
  w.page.bram.act = undefined; w.goes(100); const up = w.t
  assert.deepEqual(w.aid.of('bram'), {}); assert.equal(w.hits.out('bram'), false)
  assert.equal(w.harm.safe('bram', up + SAFE - 100), true, 'safe for three seconds'); assert.equal(w.harm.safe('bram', up + SAFE), false, 'and no more')
  assert.deepEqual(w.home, [], 'he has not been to the hospital: no way there is given')
  w.goes(2000); assert.equal(w.ups.length, 3, 'up, he is told no more')
  // Down again: her key has never come up, so nothing of it begins.
  w.page.bram.act = { f: LIES }; w.goes(5000); assert.equal(w.ups.length, 3, 'the key has to come up first')
  w.helps('ada', null); w.goes(100); w.helps('ada'); w.goes(HELPS + 100); assert.equal(w.ups.length, 4)
}
{ // Safe as whoever is back from the hospital is: until they hurt somebody. Every time, however soon after the last.
  const w = world(), ends = (how) => { w.helps('ada'); w.goes(HELPS + 200); w.page.bram.act = undefined; w.helps('ada', null); w.goes(200); how?.() }
  ends(); assert.equal(w.harm.strikes('ada', 'bram', w.t), false); assert.equal(w.harm.strikes('bram', 'ada', w.t), true); assert.equal(w.harm.safe('bram', w.t), false, 'he has hurt somebody')
  w.page.bram.act = { f: LIES }; w.goes(200); ends(); assert.equal(w.harm.safe('bram', w.t), true, 'and safe the next time')
  // With no help it is as it was: the hospital, and its own five seconds.
  const h = world(); h.harm.strikes('ada', 'bram', h.t); h.hits.struck('bram', h.t); h.page.bram.act = undefined; h.goes(100)
  const g = world(); g.page.bram.act = undefined; g.goes(100); assert.deepEqual(g.home, ['bram']); assert.equal(g.harm.safe('bram', g.t + SAFE + 500), true); assert.equal(g.harm.safe('bram', g.t + FRESH), false)
}
{ // What ends it. Each half way through; then it would be done, had it gone on; and it begins from nothing once all is well again.
  const cases = {
    'let go': (w) => { w.helps('ada', null); return () => w.helps('ada') },
    'somebody else meant': (w) => { w.helps('ada', 'cleo'); return () => { w.helps('ada', null); w.goes(100); w.helps('ada') } },
    'walked off': (w) => { w.page.ada.at = [40, 0, 0]; return () => { w.page.ada.at = [9, 0, 0] } },
    'gone up a floor': (w) => { w.page.ada.at = [9, 30, 0]; return () => { w.page.ada.at = [9, 0, 0] } },
    'hurt': (w) => { w.aid.hurt('ada') },
    'floored': (w) => { w.floored.add('ada'); return () => w.floored.delete('ada') },
    'lying down': (w) => { w.page.ada.act = { f: DOWN, h: 'bram' }; return () => w.helps('ada') },
    'knocked out': (w) => { w.page.ada.act = { f: LIES, h: 'bram' }; return () => w.helps('ada') },
    'knocked out, and said to stand': (w) => { w.page.ada.act = { f: OUT, h: 'bram' }; return () => w.helps('ada') },
    'in a car': (w) => { w.seats.add('ada'); return () => w.seats.delete('ada') },
    'at a car\'s door': (w) => { w.page.ada.act = { h: 'bram', c: ['saloon', 0, 0, 0, 3] }; return () => w.helps('ada') },
    'the world has them elsewhere': (w) => { w.away.add('ada'); return () => w.away.delete('ada') },
    'whoever lies there gives up': (w) => { w.page.bram.act = { f: DOWN | OUT }; return () => { w.page.bram.act = { f: LIES } } },
    'whoever lies there is up by themselves': (w) => { w.page.bram.act = undefined; return () => { w.page.bram.act = { f: LIES } } },
    'whoever lies there is put in a car': (w) => { w.seats.add('bram'); return () => w.seats.delete('bram') },
    'whoever lies there is thrown away': (w) => { w.page.bram.at = [-60, 0, 0]; return () => { w.page.bram.at = [0, 0, 0] } },
  }
  for (const [name, does] of Object.entries(cases)) {
    const w = world(); w.helps('ada'); w.goes(HELPS / 2)
    assert.equal(w.help.by, 'ada', name)
    const undo = does(w)
    w.goes(200); assert.equal(w.help?.by, undefined, `${name}: nobody is said to be at it any more`)
    w.goes(HELPS + 500); assert.equal(upBy(w), null, `${name}: it ends it`)
    undo?.(); w.goes(200)
    // (And the key is let go of, for what ended otherwise.)
    w.helps('ada', null); w.goes(200); w.helps('ada')
    w.goes(HELPS - 200); assert.equal(upBy(w), null, `${name}: from nothing`); w.goes(400); assert.equal(upBy(w), 'ada', `${name}: and then it works`)
  }
  // Hurt, her page has not heard it yet and goes on saying so: the key has to come up.
  const w = world(); w.helps('ada'); w.goes(1000); w.aid.hurt('ada'); w.goes(HELPS * 2); assert.equal(upBy(w), null); assert.equal(w.help.by, undefined)
  // Shot at: the world's own word for it.
  const s = world(); s.helps('ada'); s.goes(1000); s.hits.seen?.(s.folk.get('ada')); s.aid.hurt('bram'); s.goes(1000); assert.equal(s.help.by, 'ada', 'a blow at whoever lies there is not hers')
}
{ // Who can: a passive player; and whoever knocked them out. Who cannot: oneself, an actor of a rule's, a seat with no page, and nobody for one from a page before this.
  const p = world(); assert.equal(p.harm.ask({ by: 'ada', on: true }, p.t).passive, true); p.helps('ada'); p.goes(HELPS + 200); assert.equal(upBy(p), 'ada')
  const w = world(); w.page.bram.act = { f: LIES, h: 'bram' }; w.goes(HELPS * 2); assert.equal(upBy(w), null)
  for (const what of ['rule', 'seat']) { const w = world(); w.folk.get('bram')[what] = 'town'; w.helps('ada'); w.goes(HELPS * 2); assert.equal(upBy(w), null, what) }
  const old = world(); old.page.bram.act = { f: DOWN | OUT }; old.goes(100); assert.deepEqual(old.aid.of('bram'), {}, 'not offered'); old.helps('ada'); old.goes(HELPS * 2); assert.equal(upBy(old), null)
  const none = world(); none.helps('ada', 'dora'); none.goes(HELPS * 2); assert.equal(upBy(none), null)
}
{ // Done, but he gave up as it was: the hospital it is, and he is told no more. And one whose page never answers is let be.
  const w = world(); w.helps('ada'); w.goes(HELPS + 100); assert.equal(w.ups.length, 1); w.page.bram.act = { f: DOWN | OUT }; w.goes(1500); assert.equal(w.ups.length, 1); w.page.bram.act = undefined; w.goes(100); assert.deepEqual(w.home, ['bram']); assert.equal(w.harm.safe('bram', w.t + SAFE + 500), true)
  const n = world(); n.helps('ada'); n.goes(HELPS + 9000); assert.ok(n.ups.length >= 9 && n.ups.length <= 12, `told ${n.ups.length} times`); assert.deepEqual(n.help, {}); n.helps('ada', null); n.goes(100); n.helps('ada'); n.goes(1000); assert.equal(n.help.by, 'ada', 'and he can be helped again')
}
{ // Two at once: whoever was first. The other takes over from nothing when the first lets go.
  const w = world(); w.helps('ada'); w.goes(1000); w.helps('cleo'); w.goes(1000); assert.equal(w.help.by, 'ada')
  w.helps('ada', null); w.goes(200); assert.equal(w.help.by, 'cleo')
  w.goes(HELPS - 200); assert.equal(upBy(w), null, 'the first one\'s time is not the second\'s'); w.goes(300); assert.equal(upBy(w), 'cleo')
  const b = world(); b.helps('ada'); b.helps('cleo'); b.goes(HELPS + 200); assert.equal(b.ups.length, 1); assert.equal(upBy(b), 'ada')
}
{ // Whoever leaves meanwhile. The world forgets them, and nothing is said of nobody.
  const w = world(); w.helps('ada'); w.goes(1000); w.folk.delete('ada'); w.hits.left('ada'); w.aid.left('ada'); delete w.page.ada; w.goes(200); assert.deepEqual(w.help, {}); w.goes(HELPS); assert.equal(upBy(w), null)
  const b = world(); b.helps('ada'); b.goes(1000); b.folk.delete('bram'); b.hits.left('bram'); b.aid.left('bram'); delete b.page.bram; b.goes(HELPS * 2); assert.equal(upBy(b), null); assert.deepEqual(b.aid.of('bram'), {})
}
{ // Claimed and not done: from far away, or said once and then said again three seconds later.
  const far = world(); far.page.ada.at = [300, 0, 0]; far.helps('ada'); far.goes(HELPS * 3); assert.equal(upBy(far), null); assert.deepEqual(far.help, {})
  const w = world(); w.helps('ada'); w.goes(100); w.goes(HELPS, ['ada']); w.goes(300); assert.equal(upBy(w), null, 'silence is not helping'); assert.equal(w.help.by, undefined)
  // (Steps in just as it would be done.)
  const late = world(); late.page.ada.at = [300, 0, 0]; late.helps('ada'); late.goes(HELPS - 300); late.page.ada.at = [9, 0, 0]; late.goes(1000); assert.equal(upBy(late), null)
}

// ── Where from ──
{
  const flat = (_x, y) => y < 0, from = (at, yaw = 0, solid = flat, more) => reaches(at, [0, 0, 0], yaw, solid, more)
  assert.ok(Math.abs(from([9, 0, 0]) - 9) < 1e-9); assert.equal(from([NEAR + 0.5, 0, 0]), null, 'no further than an arm and a step'); assert.notEqual(from([NEAR + 0.5, 0, 0], 0, flat, 8), null)
  // Along the way they lie it is from their head and from their feet, not from their middle.
  assert.ok(from([0, 0, -18]) < 12, 'at the head'); assert.ok(from([0, 0, 18]) < 12, 'at the feet'); assert.equal(from([18, 0, 0]), null); assert.ok(from([18, 0, 0], Math.PI / 2) < 12, 'turned, the other way')
  assert.equal(from([5, HIGH + 1, 0]), null, 'from a roof'); for (const up of [5, 12, -12]) assert.notEqual(from([5, up, 0], 0, () => false), null, `${up} up`)
  // A street up a hill of one in three, along it and across, from above and below.
  const hill = (x, y) => y < Math.floor(x / 3)
  for (const x of [-12, 12]) for (const yaw of [0, Math.PI / 2]) assert.notEqual(reaches([x, Math.floor(x / 3), 0], [0, 0, 0], yaw, hill), null, `on a hill, from ${x}, lying ${yaw}`)
  // By a wall: on their side of it from everywhere, from behind it from nowhere.
  const wall = (x, y) => y < 0 || (x >= 3 && x < 5 && y < 40)
  assert.notEqual(from([-9, 0, 0], 0, wall), null); assert.notEqual(from([0, 0, 14], 0, wall), null); assert.equal(from([9, 0, 0], 0, wall), null, 'through a wall'); assert.equal(from([9, 0, 0], 0, wall, 8), null)
  // Half in a doorway (from z -4 to 4 in a wall at x 0): their head inside and their feet in the street. From inside, from the street, and from beside the door.
  const door = (x, y, z) => y < 0 || (x >= 0 && x < 2 && y < 40 && Math.abs(z) > 4)
  for (const [what, at] of [['inside', [12, 0, 2]], ['inside, beside the door', [9, 0, 7]], ['the street', [-12, 0, 0]], ['the street, beside the door', [-6, 0, 9]]]) assert.notEqual(reaches(at, [1, 0, 0], Math.PI / 2, door), null, `half in a doorway, from ${what}`)
  assert.notEqual(reaches([-5, 0, 10], [6, 0, 0], Math.PI / 2, door), null, 'only their feet are seen round it'); assert.equal(reaches([-5, 0, 10], [16, 0, 0], Math.PI / 2, door, 8), null)
  // Over something as high as her chest: her eyes are over it.
  assert.notEqual(from([9, 0, 0], 0, (x, y) => y < 0 || (x >= 6 && x < 8 && y < 11)), null)
  // A kerb between them, and one who lies in the gutter.
  const kerb = (x, y) => y < (x < 0 ? 0 : 2)
  assert.notEqual(reaches([8, 2, 0], [-6, 0, 0], 0, kerb), null)
}

// ── Lines ──
/** Ada holds the key for as long as her page would, over a line `late` ms each way, with up to `jitter` more, on which one in `loses` tellings is lost: whether Bram's page hears that he is up, and how long that took her. */
function overLine(late, jitter, loses, seed, { holds = Infinity } = {}) {
  let s = seed; const next = () => (s = (s * 16807) % 2147483647) / 2147483647
  const w = world(), due = [], page = { by: null, since: 0, held: 0, was: false }
  let up = null, t = 0, newest = -1
  for (; t < 12_000 && up === null; t += 10) {
    if (t % 100 === 0 && next() * loses > 1) { const seq = t, says = t < holds && !page.over; due.push([t + late + next() * jitter, () => { if (seq < newest) return; newest = seq; w.helps('ada', says ? 'bram' : null); w.tell('ada') }]) }
    if (t % 100 === 0) {
      w.goes(100, ['ada'])
      const help = w.help, done = w.ups.length > 0
      due.push([t + late + next() * jitter, () => { if (done && up === null) up = t; if (help?.by === 'ada') page.was = true; else if (page.was) page.over = true }])
    }
    for (const d of due.filter((x) => x[0] <= t)) { due.splice(due.indexOf(d), 1); d[1]() }
  }
  return up
}
const took = []
for (const [late, jitter, loses] of [[25, 20, 1e9], [150, 60, 20], [150, 150, 6], [300, 100, 20], [300, 200, 6]]) for (let seed = 1; seed <= 12; seed++) {
  const up = overLine(late, jitter, loses, seed * 7919)
  assert.ok(up !== null && up >= HELPS, `${late} ms each way and up to ${jitter} more, one telling in ${loses} lost: ${up}`)
  if (loses === 6) took.push(up)
  assert.equal(overLine(late, jitter, loses, seed * 7919, { holds: HELPS - 600 }), null, 'let go of half a second before the end, it is not done')
}
assert.ok(Math.max(...took) < HELPS + 1500, `on the worst line ${Math.max(...took)} ms`)

// ── The pages ──
const made = [], style = () => ({ width: '', setProperty(k, v) { this[k] = v }, removeProperty() {} })
const stub = () => { const e = { firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', heard: {}, style: style(), classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, remove() {}, setAttribute() {}, addEventListener(k, f) { e.heard[k] = f }, removeEventListener() {}, querySelector: () => stub(), querySelectorAll: () => [] }; made.push(e); return e }
globalThis.document = { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280; globalThis.innerHeight = 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener ??= () => {}; globalThis.removeEventListener ??= () => {}
const { actions } = await import('../../../engine/page/actions.ts')
const { offerEnter } = await import('../../../engine/page/hud-enter.ts')
const { stepsTo } = await import('../../../engine/page/person.ts')
const { actOf } = await import('../../../engine/page/figure-told.ts')
const { helpTold } = await import('../../../engine/page/link.ts')
const { PlayerHealth } = await import('../../../kits/combat/player-health.ts')
const { helpUp } = await import('../places/sf/main/help-up.ts')
const { knockedOut, OUT_FOR, STEADY, takesBlows } = await import('../places/sf/main/knocked-out.ts')
const F = actions.codeOf('vehicle')

/** Ada beside Bram, who lies there, and the world between them: what her page says is what he is told of, `late` seconds after. */
function street({ at = [9, 0, 0], late = 0.1 } = {}) {
  const layers = [], down = new Set(), is = { live: true, free: true, health: 100, looks: -Math.PI / 2, clock: 1000, device: 'keyboard', pressed: null, stick: [0, 0] }
  const bram = { by: 'bram', name: 'Bram', at: [0, 0, 0], yaw: 0, help: {} }, there = [bram], heard = []
  const me = { on: true, out: false, isDown: false, tends: null, carEntryPose: null, canopy: false, feet: { at: [...at], yaw: 0 } }
  const controls = { push(l) { layers.push(l); return () => { layers.splice(layers.indexOf(l), 1) } }, press: (on) => { is.pressed = on }, held: (c) => down.has(c), hold: (c, on) => { if (on) down.add(c); else down.delete(c) }, get stick() { return is.stick }, get device() { return is.device } }
  const from = made.length
  const hand = helpUp({ me, far: { me: 'ada', get live() { return is.live }, clock: () => is.clock }, controls, fallen: () => there, named: (by) => ({ bram: 'Bram', cleo: 'Cleo' })[by] ?? '', solid: (_x, y) => y < 0, looks: () => is.looks, health: () => is.health, free: () => is.free })
  const [panel, line, bar, full] = made.slice(from)
  const s = {
    is, me, bram, there, hand, layers, panel, line, bar, full, world: true,
    key(code = F, e = {}) { if (!e.repeat) down.add(code); for (const l of [...layers].reverse()) if (l.key?.(code, e)) return true; return false },
    up: (code = F) => down.delete(code),
    goes(seconds, dt = 0.05) {
      for (let n = Math.round(seconds / dt); n > 0; n--) {
        is.clock += dt; hand.frame(dt); heard.push([is.clock + late, me.tends?.by])
        while (heard.length && heard[0][0] <= is.clock) { const [, h] = heard.shift(); if (s.world && bram.help.by !== 'cleo') { if (h !== 'bram') bram.help = {}; else if (!bram.help.by) bram.help = { by: 'ada', since: is.clock * 1000 } } }
      }
    },
    says: () => (panel.hidden ? '' : line.textContent),
  }
  s.goes(0.1)
  return s
}
{ // Offered beside them, by name and by the key; nothing where nobody lies.
  const s = street(); assert.equal(s.says(), 'Hold F to help Bram up'); assert.equal(s.layers.at(-1).name, 'help'); assert.equal(s.bar.hidden, true)
  s.is.device = 'pad'; s.goes(0.1); assert.equal(s.says(), 'Hold Y to help Bram up'); s.is.device = 'touch'; s.goes(0.1); assert.equal(s.says(), 'Hold Help to help Bram up'); s.is.device = 'keyboard'
  s.bram.name = ''; s.goes(0.1); assert.equal(s.says(), 'Hold F to help them up'); s.bram.name = 'Bram'
  for (const [what, off, on] of [['far away', () => { s.me.feet.at = [30, 0, 0] }, () => { s.me.feet.at = [9, 0, 0] }], ['a menu open', () => { s.is.free = false }, () => { s.is.free = true }], ['down herself', () => { s.me.isDown = true }, () => { s.me.isDown = false }], ['flying with no body', () => { s.me.on = false }, () => { s.me.on = true }], ['the line lost', () => { s.is.live = false }, () => { s.is.live = true }], ['he is up', () => { s.there.length = 0 }, () => { s.there.push(s.bram) }]]) {
    off(); s.goes(0.1); assert.equal(s.says(), '', what); assert.equal(s.layers.length, 0, what); assert.equal(s.key(), false, `${what}: the key is not taken`); s.up(); on(); s.goes(0.1); assert.notEqual(s.says(), '', what)
  }
}
{ // Held: she says so from the first frame, shows what the world has, and nothing else is done with her hands. Done, she stands up.
  const s = street(); assert.equal(s.key(), true); s.goes(0.05); assert.equal(s.me.tends.by, 'bram'); assert.equal(s.is.pressed, false); assert.equal(s.hand.helping, 'bram')
  s.goes(1.55); assert.equal(s.says(), 'Helping Bram up'); assert.equal(s.bar.hidden, false); const half = parseInt(s.full.style.width); assert.ok(half > 40 && half < 55, `${half}% after 1.6 s`)
  for (const f of ['use', 'pointerDown', 'rightClick', 'wheel', 'zoom']) assert.equal(s.layers.at(-1)[f](), true, f)
  assert.equal(s.key(F, { repeat: true }), true); assert.equal(s.key('KeyM'), false, 'the map is still there'); s.up('KeyM')
  assert.deepEqual(actOf({ crouching: true, helps: s.me.tends.by }, { tool: 'rifle', raised: true, lit: false, aim: [0, 0], shots: 1, swings: 0, reloads: 0 }), { f: 1, h: 'bram' }, 'with nothing in her hands')
  s.goes(2); s.there.length = 0; s.goes(0.1); assert.equal(s.me.tends, null); assert.equal(s.says(), ''); assert.equal(s.layers.length, 0)
  // The key is still down: it does nothing till it goes down anew.
  s.bram.help = {}; s.there.push(s.bram); s.goes(0.5); s.key(F, { repeat: true }); s.goes(0.1); assert.equal(s.hand.helping, null); s.up(); s.key(); s.goes(0.1); assert.equal(s.hand.helping, 'bram')
}
{ // Whatever stops it.
  const cases = {
    'let go': (s) => s.up(), 'walked off': (s) => { s.key('KeyW'); s.goes(0.3) }, 'the stick': (s) => { s.is.stick = [0, -1]; s.goes(0.3) }, 'jumped': (s) => s.key(actions.codeOf('jump')),
    'hurt': (s) => { s.is.health -= 5 }, 'knocked down': (s) => { s.me.isDown = true }, 'he gave up': (s) => { s.there.length = 0 }, 'pushed away': (s) => { s.me.feet.at = [40, 0, 0] }, 'a menu': (s) => { s.is.free = false },
    'the world has it so no more': (s) => { s.world = false; s.bram.help = {} }, 'somebody else has him': (s) => { s.bram.help = { by: 'cleo', since: s.is.clock * 1000 } },
  }
  for (const [name, does] of Object.entries(cases)) { const s = street(); s.key(); s.goes(1.5); assert.equal(s.hand.helping, 'bram', name); does(s); s.goes(0.1); assert.equal(s.hand.helping, null, name); assert.equal(s.me.tends, null, name); s.goes(1); assert.equal(s.hand.helping, null, `${name}: not by itself again`) }
  // Healing is not being hurt; keys that were down as she came running are not walking off; and at the very end the key may come up.
  const s = street(); s.is.health = 40; s.key('KeyW'); s.goes(0.1); s.key(); for (let i = 0; i < 15; i++) { s.is.health += 1; s.goes(0.1) } assert.equal(s.hand.helping, 'bram'); s.up('KeyW'); s.goes(0.2); s.key('KeyW'); s.goes(0.1); assert.equal(s.hand.helping, 'bram', 'brushed'); s.goes(0.3); assert.equal(s.hand.helping, null)
  const e = street(); e.key(); e.goes(3.2); e.up(); e.goes(0.3); assert.equal(e.hand.helping, 'bram', 'the world has counted as far, and its word is on its way'); e.goes(2); assert.equal(e.hand.helping, null, 'but not for ever')
  // A world that never says so: a server from before this offers nothing, and one that does not answer is given up.
  const n = street(); n.world = false; n.key(); n.goes(2.5); assert.equal(n.bar.hidden, true, 'nothing is shown to go on that the world does not have'); n.goes(1); assert.equal(n.hand.helping, null)
  // Somebody else is at it: who, and no key.
  const o = street(); o.bram.help = { by: 'cleo', since: 1 }; o.goes(0.1); assert.equal(o.says(), 'Cleo is helping Bram up'); assert.equal(o.key(), false)
}
{ // Beside a car: whichever is nearer has the key. And no car gets it while she helps.
  const s = street(); assert.ok(s.hand.nearer < 9, 'a car has to be nearer than he is'); offerEnter('take', { verb: 'drive', name: 'car', enter() {} }); s.goes(0.1)
  assert.equal(s.says(), ''); assert.equal(s.key(), false, 'the car\'s'); s.up(); assert.ok(s.hand.nearer < 9); offerEnter('take', null); s.goes(0.1); assert.notEqual(s.says(), '')
  s.key(); s.goes(0.5); assert.equal(s.hand.nearer, -Infinity)
  const back = street(); back.is.looks = Math.PI / 2; back.goes(0.1); assert.notEqual(back.says(), '', 'behind her he is offered too'); assert.ok(back.hand.nearer > 20 + 60 * 0.5, 'but any car she looks at goes before him')
  const none = street({ at: [60, 0, 0] }); assert.equal(none.hand.nearer, Infinity)
}
{ // The car's own side of it (kits/vehicles/living): a real one stands with its flank along x = 22, Bram lies along x = 0, and she goes from the one to the other.
  const { living } = await import('../../../kits/vehicles/living/controller.ts'), { car } = await import('../../../engine/page/living.ts')
  const s = street(), pieces = new Map(), pose = { x: 0, y: 1.7, z: 0, yaw: Math.PI / 2, pitch: 0 }
  const alive = living({
    body: () => s.me.feet.at, nearer: () => s.hand.nearer, kind: () => 0, send() {}, wake() {}, piece: (id) => pieces.get(id), reported: () => undefined, pose, ground: () => 0,
    look: (_k, size) => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, movementBlocked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} },
  })
  const making = car([22, 0, -13]), [w, h, d] = making.size, com = [w / 2, h / 2, d / 2], done = alive.spawn(making)
  pieces.set(1, { pos: [22 + w / 2, h / 2, -13 + d / 2], rot: [0, 0, 0, 1], cell: 1, born: { id: 1, cells: 1, low: [22, 0, -13], size: [w, h, d], com, faces: new Uint32Array(0) }, destroy() {} })
  alive.heard({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned: 1 }, { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] })
  const thing = await done; await wait(20)
  /** She stands at `x` and looks one way (east at the car, west at Bram). */
  const has = (x, yaw) => { s.me.feet.at = [x, 0, 0]; pose.yaw = s.is.looks = yaw; for (let i = 0; i < 3; i++) { alive.frame(1 / 60); s.goes(0.05) } return alive.near === thing ? 'car' : s.says() ? 'Bram' : null }
  const east = Math.PI / 2, west = -Math.PI / 2
  assert.equal(has(9, west), 'Bram'); assert.equal(has(12, west), 'Bram'); assert.equal(has(18, east), 'car', 'by the car, looking at it')
  assert.equal(has(12, east), 'car', 'looked at, the car'); assert.equal(has(12, west), 'Bram', 'and turned round, he')
  // Over him with the car behind him, both looked at: he is the nearer.
  s.bram.at = [12, 0, 0]; assert.equal(has(6, east), 'Bram', 'he lies between her and the car'); assert.equal(has(19.5, east), 'car', 'past him')
  s.there.length = 0; assert.equal(has(6, east), 'car', 'without him the car is hers from there')
  s.there.push(s.bram); assert.equal(has(6, east), 'Bram'); s.key(); assert.equal(has(6, east), 'Bram'); s.me.feet.at = [14, 0, 0]; alive.frame(1 / 60); assert.equal(alive.near, null, 'no car while she helps')
}
{ // By touch: the thumb on the key holds it, wherever it slides, and the key stays while it does.
  const heard = {}, coarse = globalThis.matchMedia, on = globalThis.addEventListener, off = globalThis.removeEventListener
  globalThis.addEventListener = (k, f) => { heard[k] = f }; globalThis.removeEventListener = (k) => { delete heard[k] }
  globalThis.matchMedia = () => ({ matches: true }); globalThis.MutationObserver = class { observe() {} }
  const from = made.length, s = street(), key = made.slice(from).find((e) => /vw-enter-key/.test(e.className))
  s.is.device = 'touch'; assert.equal(key?.hidden, false, 'the key is there'); assert.equal(key.dataset.icon, 'hand')
  key.heard.pointerdown({ preventDefault() {} }); s.goes(1); assert.equal(s.hand.helping, 'bram'); assert.equal(key.hidden, false)
  heard.pointerup(); s.goes(0.1); assert.equal(s.hand.helping, null); assert.equal(heard.pointerup, undefined); s.goes(1); assert.equal(s.hand.helping, null)
  key.heard.pointerdown({ preventDefault() {} }); s.goes(0.5); s.is.health -= 5; s.goes(1); assert.equal(s.hand.helping, null, 'hurt'); heard.pointerup()
  s.there.length = 0; s.goes(0.1); assert.equal(key.hidden, true, 'gone with him')
  globalThis.matchMedia = coarse; globalThis.addEventListener = on; globalThis.removeEventListener = off; delete globalThis.MutationObserver
}
{ // She steps up beside whoever it is and stays there: from wherever she stood, on them too, and however they lie.
  for (const yaw of [0, 1, 2.5]) for (const at of [[14, 0, 0], [-10, 0, 9], [0, 0, 0], [1, 0, -1], [2, 0, 18]]) {
    const p = [...at], to = { by: 'bram', at: [0, 0, 0], yaw }
    let step
    for (let i = 0; i < 180; i++) { step = stepsTo(p, to); p[0] += Math.cos(step.heading) * step.pace * 45 / 60; p[2] += Math.sin(step.heading) * step.pace * 45 / 60 }
    const far = reaches(p, to.at, yaw, () => false)
    assert.ok(step.pace === 0 && Math.hypot(p[0], p[2]) > 5 && far < 8, `from ${at}, lying ${yaw}: at ${p.map((v) => v.toFixed(1))}, ${far?.toFixed(1)} cells from the body`)
  }
}
{ // Whoever lies there: the seconds stand still while somebody is at it, they see who, and may still give up. Up with 30, and it heals as after a hit.
  const layers = [], gone = [], is = { live: true, clock: 1000 }
  const me = { on: true, out: false, waits: false, for: 0, walk() {}, down(s) { me.for = s; if (!s) me.out = me.waits = false }, push() {}, flinch() {}, feet: null }
  const from = made.length; let out = null
  const health = new PlayerHealth((death) => out.begin(death), () => false)
  out = knockedOut({ me, controls: { push(l) { layers.push(l); return () => layers.splice(layers.indexOf(l), 1) }, press() {}, device: 'keyboard' }, live: () => is.live, leave() {}, hospital: (d) => gone.push(d), well: () => health.health > 0, revive: (to) => health.revive(to), named: (by) => ({ ada: 'Ada' })[by] ?? '', clock: () => is.clock })
  const [panel, line, , bar, full] = made.slice(from), blow = takesBlows({ me, live: () => is.live, busy: () => false, hurt: (d, at) => health.damage(d, at), up: (to) => out.up(to) })
  const goes = (s, help) => { for (let i = Math.round(s * 10); i > 0; i--) { is.clock += 0.1; if (help !== undefined) out.help(help); out.frame(0.1) } }
  const falls = () => { blow({ by: 'bram', hit: { damage: { kind: 'weapon', speed: 1000 }, from: { x: 0, z: 0 } } }); assert.equal(me.out, true); assert.equal(me.waits, true, 'and says that somebody may help') }
  falls(); assert.equal(actOf({ out: true, waits: true, down: true }, null).f, LIES); goes(OUT_FOR - 1, {}); assert.match(line.textContent, /Hospital in 1 s/)
  const hand = { by: 'ada', since: (is.clock + 0.1) * 1000 }; goes(2.5, hand); assert.match(line.textContent, /^Ada is helping you up · .+ to give up$/); assert.equal(bar.hidden, false); assert.ok(parseInt(full.style.width) >= 75); assert.equal(out.helper, 'Ada'); assert.equal(gone.length, 0, 'the last second stands still')
  goes(0.3, {}); assert.match(line.textContent, /Hospital in 1 s/); assert.equal(bar.hidden, true); assert.equal(gone.length, 0)
  goes(0.2, hand); blow({ by: 'bram', up: WELL }); assert.equal(me.out, false); assert.equal(me.for, 0); assert.equal(health.health, WELL); assert.equal(panel.hidden, true); assert.equal(layers.length, 0); assert.equal(gone.length, 0)
  blow({ by: 'bram', up: WELL }); health.step(5); assert.equal(health.health, WELL, 'no sooner than after a hit'); for (let i = 0; i < 20; i++) health.step(0.5); assert.equal(health.health, 100)
  // Told once more of the last time as they go down again: that is not this time's.
  falls(); goes(STEADY / 2); blow({ by: 'bram', up: WELL }); assert.equal(me.out, true); goes(1); assert.doesNotMatch(line.textContent, /helping/, 'nor is who it was')
  // The last word of a helper who was lost sight of holds nothing up for long.
  goes(1, hand); goes(OUT_FOR + 3); assert.equal(gone.length, 1)
  health.restore(); me.down(0); falls(); goes(2, hand); layers[0].key(actions.codeOf('jump')); assert.equal(gone.length, 2, 'given up all the same'); assert.equal(me.waits, false); blow({ by: 'bram', up: WELL }); assert.equal(me.out, true, 'and then nobody gets them up'); assert.equal(health.health, 0)
  for (const bad of [NaN, 0, -5, '30x']) { const h = new PlayerHealth(() => {}, () => false); h.damage({ kind: 'weapon', speed: 1e4 }, { x: 0, z: 0 }); out.up(bad); assert.equal(h.health, 0) }
}
assert.deepEqual([null, 7, 'x', {}, { by: 7 }, { by: 'ada' }, { by: 'ada', since: 'x' }, { by: 'x'.repeat(25), since: 1 }].map(helpTold), [null, null, null, {}, {}, {}, {}, {}]); assert.deepEqual(helpTold({ by: 'ada', since: 5, more: 1 }), { by: 'ada', since: 5 })
assert.deepEqual([{ h: 7 }, { h: '' }, { h: 'x'.repeat(25) }, { h: ['bram'] }].map(actTold), [null, null, null, null]); assert.deepEqual(actTold({ f: 1, h: 'bram' }), { f: 1, h: 'bram' })

// ── A real server ──
const dir = mkdtempSync(join(tmpdir(), 'help-up-')), server = await serve('/dev/null', ['--world', join(dir, 'world.log')]), people = []
let real = ''
try {
  const person = (by, at) => { const p = { by, at }; const timer = setInterval(() => fetch(`${server.url}/world/here`, { method: 'POST', body: JSON.stringify({ by, name: by, at: [p.at[0], p.at[1] + 16.5, p.at[2]], yaw: 0, seq: Date.now(), ...(p.act ? { act: p.act } : {}) }) }).catch(() => {}), 100); p.stop = () => clearInterval(timer); people.push(p); return p }
  const blows = [], last = new Map(), reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  void (async () => {
    let held = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      held = Buffer.concat([held, value])
      let at = 0
      while (held.length - at >= 12 && held.length - at >= 12 + held.readUInt32LE(at + 8)) {
        const kind = held.readUInt32LE(at), size = held.readUInt32LE(at + 8)
        if (kind === HERE || kind === BLOW) { const m = JSON.parse(held.subarray(at + 12, at + 12 + size).toString()); if (kind === BLOW) blows.push({ ...m, t: performance.now() }); else last.set(m.by, m) }
        at += 12 + size
      }
      held = held.subarray(at)
    }
  })().catch(() => {})
  const until = async (what, f, ms = 4000) => { for (const end = performance.now() + ms; performance.now() < end; await wait(20)) if (f()) return; assert.fail(`${what}: ${JSON.stringify({ blows, bram: last.get('bram') })}`) }
  const y = 1500, ada = person('ada', [9, y, 0]), bram = person('bram', [0, y, 0]), cleo = person('cleo', [900, y, 0])
  await until('three people', () => last.size === 3); assert.equal(last.get('bram').help, undefined)
  // One from a page before this lies there: nobody is offered him.
  bram.act = { f: DOWN | OUT }; await until('Bram lies', () => last.get('bram').act?.f === (DOWN | OUT)); assert.equal(last.get('bram').help, undefined)
  bram.act = { f: LIES }; await until('he can be helped', () => last.get('bram').help); assert.deepEqual(last.get('bram').help, {})
  // Cleo says so from ninety metres off; nothing comes of it.
  cleo.act = { f: 1, h: 'bram' }; await wait(HELPS + 700); assert.deepEqual(last.get('bram').help, {}); assert.equal(blows.length, 0)
  ada.act = { f: 1, h: 'bram' }; const from = performance.now()
  await until('it is Ada', () => last.get('bram').help?.by === 'ada'); assert.ok(Math.abs(last.get('bram').help.since - Date.now()) < 1000)
  assert.equal(last.get('ada').act.h, 'bram', 'everyone is told whom she helps')
  await until('and he is up', () => blows.length > 0); const { t, ...blow } = blows[0]; assert.deepEqual(blow, { by: 'bram', up: WELL }); real = `${((t - from) / 1000).toFixed(1)} s`; assert.ok(t - from > HELPS - 150 && t - from < HELPS + 1200, real)
  bram.act = undefined; await until('his page says so', () => !last.get('bram').act && !last.get('bram').help); const n = blows.length; await wait(1200); assert.ok(blows.length <= n + 1, 'he is told no more')
  // Safe where he stands. Then down once more, and she is floored by a blast half way: nobody is up.
  const status = await fetch(`${server.url}/world/ask`, { method: 'POST', body: JSON.stringify({ by: 'cleo', blast: [900, y, 200], radius: 1 }) }).then((r) => r.status); assert.ok(status < 500)
  ada.act = undefined; await wait(300); bram.act = { f: LIES }; await until('down again', () => last.get('bram').help); ada.act = { f: 1, h: 'bram' }; await until('Ada again', () => last.get('bram').help?.by === 'ada')
  blows.length = 0; ada.act = undefined; await until('let go of', () => last.get('bram').help && !last.get('bram').help.by); await wait(HELPS); assert.equal(blows.length, 0)
  ada.act = { f: 1, h: 'bram' }; await until('Ada once more', () => last.get('bram').help?.by === 'ada'); ada.stop(); await until('and she fell silent', () => !last.get('bram').help?.by); assert.equal(blows.length, 0)
} finally {
  for (const p of people) p.stop()
  await server.stop?.()
  rmSync(dir, { recursive: true, force: true })
}
console.log(`help-up: the rule and all that ends it, ${took.length / 2} slow lines that lose one telling in six (${Math.min(...took)} to ${Math.max(...took)} ms), both pages, and a real server (${real}) ok`)
process.exit(0)
