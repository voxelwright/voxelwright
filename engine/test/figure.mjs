// What the world's server takes of what a page says its own figure wears and does (rules/figure.mjs, #2447): only
// what has the one shape it may have, whoever sent it. And how others play what someone does (page/figure-told.ts): over
// an uneven line each shot is played once, at the pace it was fired, and the aim turns without a jump.
//
//   node test/figure.mjs
import assert from 'node:assert/strict'
import { actTold, skinTold } from '../rules/figure.mjs'
import { actOf, figureActs, IS } from '../page/figure-told.ts'
import { personTrack } from '../page/person-track.ts'
import { SKINS } from '../page/player-look.ts'

for (const { slug } of SKINS) assert.equal(skinTold(slug), slug, `${slug} is a body a player can choose, and the server does not pass it on`)
for (const bad of [undefined, null, 7, '', 'Style-C', '../secret', 'a/b', 'a--b', '-a', 'a-', 'a b', 'https://x', 'a'.repeat(41), ['style-c'], { slug: 'style-c' }, 'style-c\n']) assert.equal(skinTold(bad), null, `${JSON.stringify(bad)} was taken for a body`)

// ── What it does, as the server takes it ──
const REST = { crouching: false, aloft: false, falling: false, canopy: false, down: false, rising: false, vaulting: false, phone: false }
const RIFLE = { tool: 'ak47', raised: true, lit: false, aim: [0.123456, -3.05], shots: 12, swings: 0, reloads: 1 }
assert.equal(actOf(REST, null), undefined, 'standing there with empty hands was told')
assert.deepEqual(actOf(REST, { ...RIFLE, raised: false, shots: 0, reloads: 0 }), { w: 'ak47' }, 'a weapon carried and never fired says more than its name')
const said = actOf({ ...REST, crouching: true, aloft: true }, RIFLE)
assert.deepEqual(said, { w: 'ak47', a: [0.123, -3.05], n: [12, 0, 1], f: IS.crouch | IS.aloft })
assert.deepEqual(actTold(JSON.parse(JSON.stringify(said))), said, 'the server changed what a page says')
assert.ok(JSON.stringify({ act: said }).length < 70, 'armed, a telling grew by more than some tens of bytes')
for (const bad of [undefined, null, 7, 'ak47', [], {}, { f: 0 }, { f: -1 }, { f: 1.5 }, { f: 2 ** 16 }, { w: '' }, { w: '../x' }, { w: 'a'.repeat(17) }, { w: ['ak47'] }, { a: [0, 0], n: [1, 1, 1] }]) assert.equal(actTold(bad), null, `${JSON.stringify(bad)} was taken for something done`)
for (const a of [[0], [0, 0, 0], [NaN, 0], [0, Infinity], ['0', 0], [0, 1e9], { 0: 0, 1: 0, length: 2 }]) assert.deepEqual(actTold({ w: 'ak47', a }), { w: 'ak47' }, `${JSON.stringify(a)} was taken for an aim`)
for (const n of [[1, 2], [1, 2, -1], [1, 2, 0.5], [1, 2, 2 ** 31], ['1', 2, 3]]) assert.deepEqual(actTold({ w: 'ak47', n }), { w: 'ak47' }, `${JSON.stringify(n)} was taken for counts`)
// Going up a wall is told as which recording and how far into it, and played at the pace it goes (#2498).
{
  const up = (t) => actOf({ ...REST, vaulting: true, climbing: { take: 'wallClimb', t } }, null)
  assert.deepEqual(up(0.734), { f: IS.vault, m: [5, 73] })
  assert.deepEqual(actTold(JSON.parse(JSON.stringify(up(0.734)))), up(0.734), 'the server changed what a page says of a climb')
  for (const m of [[5], [64, 0], [-1, 0], [5, 6001], [5, 0.5], ['5', 1], [0, 1, 2]]) assert.equal(actTold({ m }), null, `${JSON.stringify(m)} was taken for a climb`)
  const acts = figureActs(), person = { at: [0, 0, 0], yaw: 0 }, seen = []
  let heard = 0
  for (let f = 0; f < 120; f++) { for (; heard * 100 < f * 1000 / 60 + 150; heard++) acts.hear(heard < 15 ? up(heard / 10) : undefined, 1000 + heard * 100); acts.step(1000 + f * 1000 / 60, 1 / 60); acts.wear(person, 1 / 60, false); seen.push(person.climbing?.t) }
  const gone = seen.findIndex((t) => t === undefined), steps = seen.slice(1, gone).map((t, i) => t - seen[i])
  assert.ok(gone > 88 && gone < 93, `the climb was drawn for ${gone} frames, and lasted 90`)
  assert.ok(steps.every((s) => s > 0.01 && s < 0.024), `a climb drawn in steps of ${Math.min(...steps).toFixed(3)} to ${Math.max(...steps).toFixed(3)} s a frame`)
}
const door = ['saloon-ab12cd', 2, 0, 1, 14]
assert.deepEqual(actOf(REST, null, door), { c: door })
assert.deepEqual(actTold(JSON.parse(JSON.stringify({ c: door }))), { c: door }, 'the server changed what a page says of a car’s door')
for (const c of [['a b', 0, 0, 0, 0], ['x'.repeat(65), 0, 0, 0, 0], [7, 0, 0, 0, 0], ['a', 4, 0, 0, 0], ['a', 0, 2, 0, 0], ['a', 0, 0, -1, 0], ['a', 0, 0, 0, 201], ['a', 0, 0, 0, 1.5], ['a', 0, 0, 0], ['a', 0, 0, 0, 0, 0]]) assert.equal(actTold({ c }), null, `${JSON.stringify(c)} was taken for a car's door`)
assert.deepEqual(actTold({ w: 'ak47', a: [9, 7], more: 'x'.repeat(900) }), { w: 'ak47', a: [1.571, 0.717] }, 'an aim past straight up, or something else beside it, was passed on')

// ── How it is played: ten tellings a second over a line that holds some up, drawn 60 times a second ──
let seed = 7
const chance = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32
/** A burst of `rate` shots a second from 1 s to 3 s, aim swinging over; one telling in ten never comes. */
const burst = (rate, late, frame = 1000 / 60) => {
  const track = personTrack(), acts = figureActs(), person = { at: track.at, yaw: 0, seed: 1 }, T0 = 1_000_000, sent = []
  const fired = (t) => Math.floor(Math.max(0, Math.min(2000, t - 1000)) * rate / 1000)
  for (let i = 0; i < 50; i++) {
    const t = i * 100
    if (chance() < 0.1 && i > 3 && i < 45) continue
    sent.push({ i, t, come: t + 20 + chance() * late, act: actOf(REST, { ...RIFLE, shots: 40 + fired(t), aim: [Math.sin(t / 600) * 0.5, t / 900 - Math.PI] }) })
  }
  const shots = []
  let jump = 0, was = null
  for (let now = 0; now < 5500; now += frame) {
    // (They come in the order they were sent: a line that holds one up holds up what is behind it.)
    while (sent.length && sent[0].come <= now) { const s = sent.shift(); track.hear({ at: [0, 0, 0], yaw: 0, t: T0 + s.t, n: s.i }, T0 + now); acts.hear(s.act, T0 + s.t) }
    track.draw(T0 + now, frame / 1000)
    acts.step(T0 + now - track.behind, frame / 1000)
    acts.wear(person, frame / 1000, false, (d) => { if (d.kind === 'shot') shots.push(now) })
    if (acts.raised) { if (was !== null && now > 700) jump = Math.max(jump, Math.abs(acts.pitch - was)); was = acts.pitch }
  }
  return { shots, jump, want: fired(5000), acts, person }
}
for (const rate of [10, 15]) for (const late of [10, 120]) {
  const { shots, jump, want, person } = burst(rate, late), gaps = shots.slice(1).map((t, i) => t - shots[i]), length = shots.at(-1) - shots[0]
  assert.equal(shots.length, want, `${rate} shots a second, up to ${late} ms late: ${shots.length} of ${want} were played`)
  assert.ok(Math.max(...gaps) < 2.6 * 1000 / rate, `${rate} shots a second came with a hole of ${Math.max(...gaps).toFixed(0)} ms`)
  assert.ok(Math.min(...gaps) >= 33, `${rate} shots a second came ${Math.min(...gaps).toFixed(0)} ms apart`)
  assert.ok(Math.abs(length - 2000) < 250, `a burst of 2 s took ${length.toFixed(0)} ms`)
  assert.ok(jump < 0.06, `the aim jumped ${jump.toFixed(3)} radians in a frame`)
  assert.ok(person.weaponMesh && person.weaponAnim?.tool === 'ak47' && person.move, 'the rifle is not in the hand')
}
{
  // Who comes in later, or draws again, hears no old shots; a telling heard twice or late plays nothing again; a page opened again counts from nothing.
  const acts = figureActs(), person = { at: [0, 0, 0], yaw: 0, seed: 1 }, deeds = []
  let t = 1000
  const tell = (act, at = t += 100) => { acts.hear(act, at); for (let k = 0; k < 6; k++) { acts.step(t - 100 + k * 100 / 6, 1 / 60); acts.wear(person, 1 / 60, false, (d) => deeds.push(d.kind)) } }
  const gun = (shots, reloads = 0) => actOf(REST, { ...RIFLE, shots, reloads })
  tell(gun(500)); tell(gun(500)); tell(gun(500))
  assert.deepEqual(deeds, [], 'shots from before were played to who has just come')
  tell(gun(501)); tell(gun(501)); acts.hear(gun(501), t); acts.hear(gun(500), t - 50); tell(gun(501)); tell(gun(501))
  assert.deepEqual(deeds, ['shot'])
  tell(gun(501, 1)); tell(gun(501, 1)); tell(gun(501, 1))
  assert.deepEqual(deeds, ['shot', 'reload'])
  const first = figureActs(), once = []
  for (const [i, act] of [{ w: 'ak47' }, gun(1), gun(1), gun(1)].entries()) { first.hear(act, i * 100); first.step(i * 100 - 50, 0.1); first.wear(person, 0.1, false, (d) => once.push(d.kind)) }
  assert.deepEqual(once, ['shot'], 'the first shot of all was not played')
  tell(undefined); tell(undefined); tell(undefined)
  assert.equal(acts.tool, null)
  tell(gun(520, 1)); tell(gun(520, 1)); tell(gun(3)); tell(gun(3)); tell(gun(900)); tell(gun(900)); tell(gun(900))
  assert.deepEqual(deeds, ['shot', 'reload'], 'a new count was played as a burst')
  tell(actOf({ ...REST, crouching: true, down: true, vaulting: true }, null)); tell({ w: 'constructor', n: [0, 0, 0] })
  assert.ok(person.crouching && person.vaulting && acts.is(IS.down))
  // (The rifle is put away over most of a second.)
  for (let i = 0; i < 12; i++) tell({ w: 'constructor', n: [9 + i, 0, 0] })
  assert.ok(acts.tool === null && !person.weaponMesh && !person.crouching && deeds.length === 2, 'a weapon there is none of was drawn')
}
console.log(`figure: ok (${SKINS.length} bodies pass, and what a figure does: 10 and 15 shots a second over an even and an uneven line)`)
