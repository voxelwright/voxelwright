// Players can hurt each other (#2447): whom a page says it hit, and what the world makes of it (engine/rules/hits.ts).
// The shape of a hit; a table of shots that land and that do not; a shot at a runner over lines late and uneven, played by
// hand from seeds with the page's own drawing of others and its own queue; the way back from a knockout; and a real
// server. No browser, no GPU.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { budgetOf, INFLIGHT_MOST, shotCost } from '../../../engine/door.mjs'
import { actTold, DOWN, OUT } from '../../../engine/page/act.ts'
import { actOf } from '../../../engine/page/figure-told.ts'
import { HIT_FOLD, HIT_UNANSWERED, shotQueue } from '../../../engine/page/fired.ts'
import { doorClock } from '../../../engine/page/door-clock.ts'
import { personTrack } from '../../../engine/page/person-track.ts'
import { PlayerHealth } from '../../../kits/combat/player-health.ts'
import { WEAPONS } from '../../../kits/combat/combat-tools.ts'
import { hits as hitting } from '../../../engine/rules/hits.ts'
import { harm as harms } from '../../../engine/rules/harm.ts'
import { honestPlaces } from '../../../engine/rules/honest-place.ts'
import { FRESH, FRESH_AGAIN, passives } from '../../../engine/rules/passive.ts'
import { mark, markHeard } from '../../../engine/rules/sampled.ts'
import { BLADE_HIT, HIT_OLDEST, hitCost, HITS_MOST, hitsTold, HURTS, LASER, LASER_HIT, ROUND, speedFor } from '../../../engine/rules/shots.ts'
import { friendsHit, shootable } from '../places/sf/main/friends-hit.ts'
import { weaponPose } from '../../../engine/page/weapon-pose.ts'
import { traceFirearmImpact, traceWorldRay } from '../../../engine/page/ray-hit.ts'
import { serve } from '../../../engine/test/kit.mjs'
import { car } from '../../../engine/test/lib/fleet-record.ts'
import { BLOW, HERE } from '../../../engine/serve/protocol.ts'

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l) }
const hit = (more = {}) => { const h = { whom: 'bram', weapon: 1, part: 1, fired: 1e12, behind: 150, from: [0, 13, 0], way: [1, 0, 0], much: 0, ...more }; return [h.whom, h.weapon, h.part, h.fired, h.seen ?? (Number(h.fired) || 0) - h.behind, ...h.from, ...h.way, h.much] }

// ── Shape ──
for (const good of [hit(), hit({ weapon: LASER_HIT, much: 0.25 }), hit({ weapon: BLADE_HIT }), hit({ part: 0 })]) assert.notEqual(typeof hitsTold([good]), 'string', JSON.stringify(good))
for (const bad of [[], 'x', null, 7, {}, hit({ whom: 7 }), hit({ whom: '' }), hit({ whom: 'x'.repeat(25) }), hit({ whom: ['bram'] }), hit({ weapon: 3 }), hit({ weapon: '1' }), hit({ weapon: 'constructor' }), hit({ part: 3 }), hit({ part: 'costs' }), hit({ fired: NaN }), hit({ fired: '1' }), hit({ seen: -1 }), hit({ seen: NaN }), hit({ seen: '1' }), hit({ from: [NaN, 0, 0] }), hit({ from: [1e12, 0, 0] }), hit({ way: [0, 0, 0] }), hit({ way: [3, 0, 0] }), hit({ much: 1 }), hit({ weapon: LASER_HIT }), hit({ weapon: LASER_HIT, much: 99 }), [...hit(), 1], [hit()]]) assert.equal(typeof hitsTold([bad]), 'string', JSON.stringify(bad))
for (const list of [undefined, null, {}, 'x', [], Array(HITS_MOST + 1).fill(hit())]) assert.equal(typeof hitsTold(list), 'string')
assert.equal(budgetOf({ hits: [hit()] }), 'shot')
for (const v of [undefined, null, 7, 'x', {}, Array(1e5).fill(hit())]) { const n = shotCost({ hits: v }); assert.ok(n >= 0.25 && n <= 12) }
assert.ok(shotCost({ shots: [[ROUND, 1, 0, 0, 0, 1, 0, 0, 9, 0]], hits: [hit()] }) * (1000 / HIT_FOLD) <= 4, 'somebody held under fire is within what one visitor may fire in a second')
assert.ok(shotCost({ hits: Array(HITS_MOST).fill(hit()) }) >= 3, 'an ask full of hits costs what they are to look at')

// ── What it costs ──
{
  // Told as a round's speed, a page's health (one from before this too) takes off what the table says; and the table has every gun of the game, at its pace.
  for (const [weapon, { costs }] of Object.entries(HURTS)) for (const part of [0, 1, 2]) {
    if (Number(weapon) === LASER_HIT) continue
    const h = new PlayerHealth(() => {}, () => false), cost = hitCost(Number(weapon), part)
    h.damage({ kind: 'weapon', speed: speedFor(cost) }, { x: 0, z: 0 })
    assert.ok(Math.abs(100 - h.health - Math.min(100, cost)) < 0.1, `${weapon} costs ${100 - h.health}, not ${cost}`)
    assert.ok(costs[0] >= costs[1] && costs[1] >= costs[2])
  }
  for (const [name, gun] of Object.entries(WEAPONS)) {
    const h = HURTS[gun.ballisticCaliber]
    assert.ok(h, `${name} hurts`)
    const between = Math.max(60_000 / gun.rpm, (gun.boltSec ?? 0) * 1000)
    assert.ok(h.every <= between + 1 && h.every > between * 0.85, `${name} fires every ${between.toFixed(0)} ms, and the world takes one every ${h.every}`)
  }
}

const says = [], cheap = []
// ── The table ──
/** A world with a wall at x = 100, from the ground to 40, and people who stand or walk in it, told ten times a second. */
function world({ wall = false, passive = passives(), held = new Set() } = {}) {
  const folk = new Map(), hurt = [], looked = { cells: 0 }
  const judge = hitting({
    folk, solid: (x, y, z) => { looked.cells++; return y < 0 || (wall && x >= 100 && x < 102 && y < 40 && z > -60) },
    honest: (by) => !held.has(by), may: (a, b, now) => passive.mayHurt(a, b, now), woke: (by, now) => passive.arrived(by, now, true),
    strikes: (a, b, now) => { if (!passive.mayHurt(a, b, now)) return false; passive.hurt(a, b, now); return true },
    hurt: (whom, cost, by) => hurt.push({ whom, cost, by }),
  })
  const at = (by, x, z, t, y = 0) => {
    const p = folk.get(by) ?? folk.set(by, { by, seat: false }).get(by)
    p.at = [x, y, z]; p.yaw = 0
    markHeard(p, t, t); judge.seen(p)
  }
  return { folk, judge, hurt, at, passive, looked }
}
const NOW = 1_700_000_000_000
/** Ada at x = 0 and Bram at x = 200 who runs along z at 45 cells a second, for two seconds up to NOW. */
const scene = (o = {}) => { const w = world(o); for (let t = -2000; t <= 0; t += 100) { w.at('ada', 0, 0, NOW + t); w.at('bram', 200, t * 0.045, NOW + t) } return w }
/** A shot of Ada's at where Bram was `ago` ms before NOW, `beside` cells off. */
const shot = (ago = 200, more = {}) => { const { beside = 0, from = [0, 13, 0], up = 13, ...rest } = more, to = [200, up, -ago * 0.045 + beside]; return hit({ from, way: unit(to.map((v, i) => v - from[i])), fired: NOW - 50, behind: ago - 50, ...rest }) }
{
  const one = (name, want, h = shot(), o = {}) => { const w = o.w ?? scene(o); o.before?.(w); const [why] = w.judge.judge(o.by ?? 'ada', [h], o.now ?? NOW); assert.equal(why, want, `${name}: ${why || 'it hit'}`); assert.equal(w.hurt.length, want ? 0 : 1, name); return w }
  assert.deepEqual(one('a fair hit', '').hurt, [{ whom: 'bram', cost: HURTS[1].costs[1], by: 'ada' }])
  assert.equal(one('in the head', '', shot(200, { part: 0, up: 16 })).hurt[0].cost, HURTS[1].costs[0])
  assert.equal(one('said to be the head, and at the knees', '', shot(200, { part: 0, up: 5 })).hurt[0].cost, HURTS[1].costs[1])
  one('through a wall', 'wall', shot(), { wall: true })
  one('over the wall, from a roof', '', shot(200, { from: [0, 80, 0] }), { wall: true, before: (w) => w.at('ada', 0, 0, NOW + 50, 67), now: NOW + 50 })
  one('1.5 m beside them', 'beside', shot(200, { beside: 15 }))
  one('1.5 m beside them on the other side', 'beside', shot(200, { beside: -15 }))
  one('over their head', 'beside', shot(200, { up: 40 }))
  one('where they were two seconds ago', 'late', shot(HIT_OLDEST + 40, { fired: NOW - 45, behind: HIT_OLDEST - 5 }))
  one('at a place of two seconds ago, said to be now', 'beside', (() => { const h = shot(2000); h[3] = NOW - 50; h[4] = NOW - 200; return h })())
  one('where they were a second ago, by a clock that is five seconds fast', 'beside', shot(1000, { fired: NOW + 5000, behind: 5 }))
  one('where they will be in a third of a second, said to be seen in the time to come', 'beside', shot(-330, { fired: NOW, seen: NOW + 5000 }))
  one('a fair hit, by a clock that is five seconds fast', '', shot(200, { fired: NOW + 5000, behind: 5200 }))
  one('a fair hit, by a clock that is five seconds slow', '', shot(200, { fired: NOW - 5000, behind: -4800 }))
  one('at one who left', 'nobody', shot(), { before: (w) => { w.folk.delete('bram'); w.judge.left('bram') } })
  one('at one who never was', 'nobody', shot(200, { whom: 'cleo' }))
  one('by one who never was', 'nobody', shot(), { by: 'cleo' })
  one('at oneself', 'oneself', shot(200, { whom: 'ada' }))
  one('at someone no player plays', 'nobody', shot(), { before: (w) => { w.folk.get('bram').rule = 'town' } })
  one('at a passive one', 'spared', shot(), { before: (w) => w.passive.ask('bram', true, NOW - 1) })
  one('by a passive one', 'spared', shot(), { before: (w) => w.passive.ask('ada', true, NOW - 1) })
  one('at one just arrived', 'spared', shot(), { before: (w) => w.passive.arrived('bram', NOW - 4000) })
  one('at one who arrived a while ago', '', shot(), { before: (w) => w.passive.arrived('bram', NOW - 5001) })
  one('at one down', 'down', shot(), { before: (w) => w.judge.says('bram', true, NOW - 10) })
  one('by one down, fired since', 'fired down', shot(), { before: (w) => w.judge.says('ada', true, NOW - 100) })
  one('by one down, fired before', '', shot(), { before: (w) => w.judge.says('ada', true, NOW - 20) })
  one('at one the world has elsewhere', 'place', shot(), { held: new Set(['bram']) })
  one('by one the world has elsewhere', 'place', shot(), { held: new Set(['ada']) })
  one('from beside them, not from the hand', 'hand', shot(200, { from: [150, 13, 0] }))
{
    const w = world({ wall: true })
    for (let t = -800; t <= 0; t += 100) { w.at('ada', 90, -9, NOW + t); w.at('bram', 200, -9, NOW + t) }
    one('from the hand held through a wall', 'hand', hit({ from: [106, 13, -9], fired: NOW - 20 }), { w })
  }
  // Somebody three cells behind the wall, and whoever fires from far, from arm's length and with the muzzle on it; and with no wall there.
  for (const [what, weapon, x] of [['a round', 1, 0], ['a round', 1, 96], ['a round', 1, 99.5], ['the laser', LASER_HIT, 0], ['the laser', LASER_HIT, 99.5], ['the blade', BLADE_HIT, 90], ['the blade', BLADE_HIT, 99.5]]) for (const up of [3, 9, 16]) for (const wall of [true, false]) {
    const w = world({ wall })
    for (let t = -800; t <= 0; t += 100) { w.at('ada', x - 5, 0, NOW + t); w.at('bram', 105, 0, NOW + t) }
    one(`${what} from ${x} at ${up} cells up, three cells behind ${wall ? 'a wall' : 'nothing'}`, wall ? 'wall' : '', hit({ weapon, much: weapon === LASER_HIT ? 0.1 : 0, from: [x, 13, 0], way: unit([105 - x, up - 13, 0]), fired: NOW - 20 }), { w })
  }
  // (And one who leans on the wall this side of it, or stands on the ground fired down at, is hit.)
  for (const [what, from, to] of [['with his back to a wall', [0, 13, 0], [97, 9, 0]], ['at the feet, from a roof', [40, 80, 0], [94.5, 1, 0]], ['along the wall he leans on', [97, 13, -200], [98, 9, 0]]]) {
    const w = world({ wall: true })
    for (let t = -800; t <= 0; t += 100) { w.at('ada', from[0], from[2], NOW + t, from[1] - 13); w.at('bram', 97, 0, NOW + t) }
    one(what, '', hit({ from, way: unit(to.map((v, i) => v - from[i])), fired: NOW - 20 }), { w })
  }
  one('a blade that does not reach', 'beside', shot(200, { weapon: BLADE_HIT }))
  assert.equal(one('the laser', '', shot(200, { weapon: LASER_HIT, much: 0.25 })).hurt[0].cost, 15)
  // A passenger has their seat before they are at its door: they are hit on their way there, as well as in it, for as long as they say so.
  {
    const way = ({ from = 60, until = 0, sits = true } = {}) => {
      const w = world()
      for (let t = -2000; t <= 0; t += 100) {
        w.at('ada', 0, 0, NOW + t); w.at('bram', 200, 0, NOW + t)
        if (sits && t > -1200) { const p = w.folk.get('bram'); p.riding = 'saloon'; mark(p, NOW + t, 'saloon'); w.judge.seen(p); if (t <= until) w.judge.walks(p, [200, 0, from + t * 0.045], NOW + t) }
      }
      return w
    }, at = (z, up = 13) => hit({ from: [0, 13, 0], way: unit([200, up - 13, z]), fired: NOW - 50, behind: 150 })
    one('a passenger on the way to the door', '', at(60 - 9), { w: way() })
    one('a metre and a half beside them there', 'beside', at(60 - 9 + 15), { w: way() })
    one('over their head there', 'beside', at(60 - 9, 40), { w: way() })
    one('at the seat that is theirs', '', at(0, 8), { w: way() })
    one('on the way, by one who says that he walks far from his seat', 'beside', at(200 - 9), { w: way({ from: 200 }) })
    one('on the way, once he sits', 'beside', at(60 - 9 - 0.7 * 45), { w: way({ until: -700 }) })
    one('at a passenger down on the way', 'down', at(60 - 9), { w: way(), before: (w) => w.judge.says('bram', true, NOW - 10) })
  }
  // Two people down each other: both had fired before either knew.
  { const w = scene(), back = hit({ whom: 'ada', from: [200, 13, 0], way: [-1, 0, 0], fired: NOW - 50, behind: 150 })
    assert.deepEqual(w.judge.judge('ada', [shot()], NOW), ['']); w.judge.says('bram', true, NOW)
    assert.deepEqual(w.judge.judge('bram', [back], NOW + 30), [''], 'what Bram had fired still lands') }
}
// Too fast: a gun lands no more than it fires, whatever its page says of when, all at once or spread out.
for (const [weapon, { every }] of Object.entries(HURTS)) {
  if (Number(weapon) === LASER_HIT || Number(weapon) === BLADE_HIT) continue
  const run = (pace, late = () => 0) => { const w = scene(); let n = 0, m = 0; for (let t = 0; t < 6000; t += pace) { for (let k = m; k * 100 <= t; k++, m++) { w.at('ada', 0, 0, NOW + k * 100); w.at('bram', 200, 0, NOW + k * 100) } const lag = late(); n += w.judge.judge('ada', [hit({ weapon: Number(weapon), from: [0, 13, 0], fired: NOW + t - lag, behind: 100 })], NOW + t).filter((x) => !x).length } return n }
  const fair = Math.ceil(6000 / every), next = ((s) => () => (s = (s * 16807) % 2147483647) / 2147483647)(7)
  assert.ok(run(every) >= fair - 1, `${weapon}: ${run(every)} of ${fair} at its own pace`)
  assert.ok(run(every, () => next() * 60) >= fair * 0.95, `${weapon}: ${run(every, () => next() * 60)} of ${fair} unevenly`)
  assert.ok(run(every / 3) <= fair + 1 + 200 / every, `${weapon}: three times as fast lands ${run(every / 3)}, not ${fair}`)
  const w = scene(), all = w.judge.judge('ada', Array.from({ length: HITS_MOST }, () => { const h = shot(); h[1] = Number(weapon); return h }), NOW)
  assert.ok(all.filter((x) => !x).length <= 2 + 200 / every, `${weapon}: ${all.filter((x) => !x).length} of ${HITS_MOST} at once`)
}

// A page that sends all the hits the door lets by, at seven people a long way off, with whatever weapon is quickest: it costs
// the world next to nothing, and nobody is told of more blows than one hand can strike.
{
  const flood = (what, away) => {
    const w = world(), names = Array.from({ length: 7 }, (_, i) => `p${i}`), long = 4000
    const tell = (t) => { w.at('ada', 0, 0, NOW + t); names.forEach((n, i) => w.at(n, away, i * 40, NOW + t)) }
    for (let t = -800; t <= 0; t += 100) tell(t)
    let spent = 0, n = 0
    for (let t = 0; t < long; t += 1000 / 15) {
      tell(t)
      const list = Array.from({ length: HITS_MOST }, () => { const i = n++ % 7, [weapon, much] = what(n), to = [away, -4, i * 40]; return hit({ whom: names[i], weapon, much, from: [0, 13, 0], way: unit(to), fired: NOW + t - (n % 5) * 100, behind: 0 }) })
      const from = performance.now(); w.judge.judge('ada', list, NOW + t); spent += performance.now() - from
    }
    return { blows: w.hurt.length / long * 1000, spent: spent / long * 1000, cells: w.looked.cells / long * 1000 }
  }
  for (const [name, what, away] of [['the laser, a moment at a time', () => [LASER_HIT, 0.001], 440], ['rounds', () => [0, 0], 4000], ['every weapon by turns', (n) => [[0, 1, 2, 5, 6][n % 5], 0], 4000]]) {
    // (The quickest of three: another job on this machine is none of its cost.)
    const runs = [1, 2, 3].map(() => flood(what, away)), spent = Math.min(...runs.map((r) => r.spent)), { blows, cells } = runs[0]
    assert.ok(blows > 0 && blows <= 18, `${name}: ${blows.toFixed(1)} blows a second`)
    assert.ok(cells < 80_000, `${name}: ${cells.toFixed(0)} cells looked at a second`)
    assert.ok(spent < 5, `${name}: ${spent.toFixed(1)} ms of each second`)
    cheap.push(`${name} ${blows.toFixed(1)} blows and ${spent.toFixed(2)} ms`)
  }
  // Nor is it dearer against somebody who cannot be hurt, or through a wall.
  const w = scene({ wall: true }), at = NOW, all = w.judge.judge('ada', Array(HITS_MOST).fill(shot()), at)
  assert.ok(all.filter((x) => x === 'wall').length <= 4 && w.looked.cells < 4 * 260, `${w.looked.cells} cells for an ask full of hits through a wall`)
  const p = scene(); p.passive.ask('bram', true, NOW - 1); p.judge.judge('ada', Array(HITS_MOST).fill(shot()), NOW); assert.equal(p.looked.cells, 0)
}

// ── A runner, over a line ──
/**
 * Bram runs, turns and stops; Ada's page draws him as it does (person-track.ts) and she fires a rifle at what it draws, over
 * lines `late` ms one way and up to `jitter` more, by a clock `skew` ms ahead of the world's (door-clock.ts). Answers how many of her shots landed, and `beside`: of the same shots 1.5 m off.
 */
async function hunt(late, jitter, seed, beside = 0, skew = 0) {
  let s = seed; const next = () => (s = (s * 16807) % 2147483647) / 2147483647
  const w = world(), track = personTrack(), events = [], door = doorClock(() => clock - NOW), page = () => door.now()
  const at = (t, f) => { let i = events.length; while (i > 0 && events[i - 1][0] > t) i--; events.splice(i, 0, [t, f]) }
  // Each line keeps its order.
  const line = () => { let free = 0; return (t, f) => { free = Math.max(free, t + late + next() * jitter); at(free, f) } }
  const bramUp = line(), adaUp = line(), adaDown = line(), answers = line()
  let x = 300, z = 0, way = 0, pace = 45, turn = 0, fired = 0, landed = 0, clock = NOW
  const q = shotQueue((_shots, hits) => new Promise((ok) => adaUp(clock, () => { const now = clock; landed += w.judge.judge('ada', hits, now).filter((y) => !y).length; answers(now, () => ok(true)) })), () => clock, (f, ms) => at(clock + ms, f))
  const friends = friendsHit({ far: { clock: () => page() / 1000 }, aimed: () => [{ by: 'bram', seed: 7, at: track.at, person: {}, seen: track.seen, passive: false, out: false }], thing: () => undefined, clear: () => true, mark: () => {}, now: () => clock - NOW })
  door.heard(0, NOW + skew, 0)
  for (let t = 0; t < 20_000; t += 100 / 6) at(NOW + t, () => {
    const dt = 1 / 60, now = clock
    if (now >= turn) { turn = now + 300 + next() * 1200; way = next() * Math.PI * 2; pace = next() < 0.2 ? 0 : 45; if (Math.hypot(x - 300, z) > 250) way = Math.atan2(-z, 300 - x) }
    x += Math.cos(way) * pace * dt; z += Math.sin(way) * pace * dt
    track.draw(page(), dt)
    // A rifle, ten a second, at some part of him that is drawn.
    if (t > 2000 && Math.floor(t / 100) !== Math.floor((t - 100 / 6) / 100)) {
      fired++
      const to = [track.at[0], 3 + next() * 13, track.at[2]], from = [2, 13, 1], l = Math.hypot(to[0] - from[0], to[2] - from[2]), off = beside || (next() - 0.5) * 6
      to[0] -= (to[2] - from[2]) / l * off; to[2] += (to[0] - from[0]) / l * off
      const dir = unit(to.map((v, i) => v - from[i]))
      q.fire([ROUND, 1, ...from, ...dir, l, 0], friends.round(1, from, dir, { pos: to, npcSeed: 7, npcBone: 1 }))
    }
  })
  for (let t = 0; t < 20_000; t += 100) at(NOW + t + 3, () => {
    const now = clock, tell = { x, z, seq: t }
    bramUp(now, () => { const p = w.folk.get('bram') ?? w.folk.set('bram', { by: 'bram', seat: false }).get('bram'); p.at = [tell.x, 0, tell.z]; p.yaw = 0; const m = markHeard(p, clock, tell.seq), told = { by: 'bram', at: [m.x, m.y, m.z], yaw: 0, t: m.t, n: m.n }; w.judge.seen(p); adaDown(clock, () => track.hear(told, page())) })
    adaUp(now, () => w.at('ada', 0, 0, clock))
  })
  // (An answer is heard before the next thing happens.)
  while (events.length) { const [t, f] = events.shift(); clock = Math.max(clock, t); f(); await null; await null; await null }
  return { fired, landed }
}
for (const ping of [0, 50, 100, 200, 300]) for (const jitter of [0, 20, 60]) {
  let fired = 0, landed = 0, off = 0
  for (let seed = 1; seed <= 4; seed++) { const r = await hunt(ping / 2, jitter, seed * 7919); fired += r.fired; landed += r.landed; for (const side of [15, -15]) off += (await hunt(ping / 2, jitter, seed * 7919, side)).landed }
  assert.ok(landed >= fired * 0.95, `there and back in ${ping} ms and up to ${jitter} more each way: ${landed} of ${fired} landed`)
  assert.equal(off, 0, `there and back in ${ping} ms and ${jitter}: ${off} landed 1.5 m beside him`)
  if (jitter === 60) says.push(`${ping} ms ${(100 * landed / fired).toFixed(1)}%`)
}
// By a clock that is out by as much as a bad line makes it (and by more, where no door says the time): the same.
for (const skew of [-2000, -560, -500, 160, 500]) {
  let fired = 0, landed = 0, off = 0
  for (let seed = 1; seed <= 4; seed++) { const r = await hunt(50, 40, seed * 7919, 0, skew); fired += r.fired; landed += r.landed; off += (await hunt(50, 40, seed * 7919, 15, skew)).landed }
  assert.ok(landed >= fired * 0.95, `by a clock ${skew} ms out: ${landed} of ${fired} landed`)
  assert.equal(off, 0, `by a clock ${skew} ms out: ${off} landed 1.5 m beside him`)
}
// (Not held to: a line this slow draws him over a third of a second ago, and by the time her word is there it is over HIT_OLDEST.)
const slow = await hunt(300, 20, 7919)
says.push(`600 ms ${(100 * slow.landed / slow.fired).toFixed(1)}%`)

// ── What the page says ──
{
  const sent = [], marks = [], body = (more) => ({ by: 'bram', seed: 7, at: [100, 0, 0], person: {}, seen: 999_819.6, passive: false, out: false, ...more })
  let there = [body()], t = 0, open = true, harmless = false
  const f = friendsHit({ far: { clock: () => 1000, shots: { hit: (h) => sent.push(h) } }, aimed: () => there, thing: (id) => (id === 5 ? 'car' : undefined), clear: () => open, harmless: () => harmless, mark: (weapon, head) => marks.push(weapon + (head ? '!' : '')), now: () => t })
  const met = { pos: [97, 12, 0], npcSeed: 7, npcBone: 2, bodyId: 0 }, from = [0, 13, 0], way = [1, 0, 0]
  assert.deepEqual(f.round(1, from, way, met), ['bram', 1, 0, 1_000_000, 999_820, 0, 13, 0, 1, 0, 0, 0])
  assert.notEqual(typeof hitsTold([f.round(1, from, way, { ...met, npcBone: 4 })]), 'string')
  assert.equal(f.round(1, from, way, null), null)
  assert.equal(f.round(1, from, way, { ...met, npcSeed: 8 }), null, 'someone of the street is nobody\'s player')
  // A round and the laser find a player's figure as they find a pedestrian's: the street's own people are one list, and players another.
  const street = [{ seed: 8, at: [50, 0, 40], yaw: 0 }], bram = body({ person: { seed: 7, at: [100, 0, 0], yaw: Math.PI / 2 } })
  const world = { worldKind: () => 0 }, round = (up, players, to = [100, up, 0]) => traceFirearmImpact(from, unit(to.map((v, i) => v - from[i])), 3000, world, shootable(street, players))
  for (const [up, part] of [[16, 0], [11, 1]]) { const met = round(up, [bram]); assert.equal(met?.npcSeed, 7, `a round at ${up} cells meets him`); there = [bram]; assert.equal(f.round(1, from, way, met)[2], part) }
  assert.equal(round(11, [bram], [50, 11, 40])?.npcSeed, 8)
  assert.equal(round(11, [bram], [100, 11, 15]), null, '1.5 m beside him it goes on')
  assert.equal(traceWorldRay(from, way, 3000, { ...world, people: shootable(street, [bram]) })?.npcSeed, 7, 'the laser too')
  for (const more of [{ passive: true }, { out: true }, { riding: 'car', person: { ...bram.person, inCar: true } }]) assert.equal(round(11, [{ ...bram, ...more }]), null, `not one who is ${Object.keys(more)}`)
  // On a scooter there is no roof: the rider is met over it, from the seat's height less the legs up to the head, and not over that.
  const rider = { ...bram, riding: 'scooter', at: [100, 8, 0], person: { ...bram.person, at: [100, 8, 0] } }
  for (const [up, part] of [[19, 0], [13, 1], [24, null]]) { const met = round(up, [rider]); assert.equal(met?.npcSeed ?? null, part === null ? null : 7, `a rider at ${up} cells`); there = [rider]; if (part !== null) { const h = f.round(1, from, way, met); assert.equal(h[0], 'bram'); assert.equal(h[2], part) } }
  assert.equal(traceWorldRay(from, way, 3000, { ...world, people: shootable(street, [rider]) })?.npcSeed, 7, 'by the laser too')
  // Two of one name wear one number: the nearer to where it landed.
  there = [body({ by: 'far', at: [400, 0, 0] }), body()]
  assert.equal(f.round(1, from, way, met)[0], 'bram')
  for (const more of [{ passive: true }, { out: true }]) { there = [body(more)]; const had = marks.length; assert.equal(f.round(1, from, way, met), null); assert.equal(marks.length, had, 'and no mark is shown') }
  // One in a car: the line goes through where they sit.
  there = [body({ riding: 'car', at: [100, 10, 0] })]
  assert.equal(f.round(1, from, way, { pos: [92, 12, 0], bodyId: 5 })[0], 'bram')
  assert.equal(f.round(1, from, unit([1, 0, 0.12]), { pos: [92, 12, 11], bodyId: 5 }), null)
  // In a car that has stood for a minute nothing was heard since: the hit is still one the world can take, and so are the rounds told with it.
  for (const more of [{ seen: 999_100 }, { riding: 'car', seen: 940_000 }]) { there = [body({ at: [100, more.riding ? 10 : 0, 0], ...more })]; const h = f.round(1, from, way, more.riding ? { pos: [92, 12, 0], bodyId: 5 } : met); assert.notEqual(typeof hitsTold([h]), 'string', JSON.stringify(more)) }
  // (`at` is the seat: they are hit from there up to their head, and not through the roof over it.)
  for (const [y, hits] of [[-4, false], [3, true], [7, true], [11, true], [15, true], [18, false]]) assert.equal(!!f.round(1, [0, 10 + y, 0], way, { pos: [92, 10 + y, 0], bodyId: 5 }), hits, `${y} cells over the seat`)
  there = [body({ riding: 'car', at: [100, 10, 0] }), body({ by: 'cleo', riding: 'car', at: [100, 10, 8] })]
  for (const [z, who] of [[1, 'bram'], [7, 'cleo']]) assert.equal(f.round(1, [0, 16, z], way, { pos: [92, 16, z], bodyId: 5 })[0], who)
  there = [body()]
  f.blade([92, 12, -6], [99, 10, 2]); f.blade([92, 12, -5], [99, 10, 3]); t = 500; f.blade([92, 12, -6], [99, 10, 2]); f.blade([60, 12, 0], [70, 12, 0])
  assert.equal(sent.length, 2, 'one swing is one hit')
  // Not through a wall, and nobody who is passive hits anybody or sees the mark of it.
  { const had = [sent.length, marks.length]; t = 1500; open = false; f.blade([92, 12, -6], [99, 10, 2]); open = true; harmless = true
    f.blade([92, 12, -6], [99, 10, 2]); assert.equal(f.round(1, from, way, met), null); assert.equal(f.laser(from, way, met, 0.016), false); harmless = false
    assert.deepEqual([sent.length, marks.length], had); f.blade([92, 12, -6], [99, 10, 2]); assert.equal(sent.length, had[0] + 1); sent.pop() }
  assert.notEqual(typeof hitsTold(sent), 'string')
  // A swing, as the figure is asked to strike it (its yaw: 0 is -z), is one hit at whoever is before it, and none at anyone behind it or too far.
  for (const [z, hits] of [[-9, 1], [-14, 1], [-32, 0], [12, 0]]) {
    there = [body({ at: [0, 0, z] })]; t += 5000
    const had = sent.length, act = { tool: 'saber', saberIgnited: true, saberSwinging: true, saberSwingSide: 1, saberSwingTime: 0.26, saberRecoverTime: 0.22 }
    for (let s = 0; s < 0.26; s += 1 / 60) { t += 16; f.swing([0, 0, 0], weaponPose({ ...act, saberSwingT: s }, [0, 0, 0], 0, [0, -0.1, -1], null, 1, false).move.aim) }
    assert.equal(sent.length - had, hits, `a swing at somebody ${-z} cells ahead`)
  }
  there = [body()]
  assert.equal(f.laser(from, way, met, 0.016), true)
  assert.notEqual(typeof hitsTold([sent.at(-1)]), 'string')
  // Held on somebody the laser is one hit an ask, as long as it was held.
  let clock = 0; const waits = [], asks = [], q = shotQueue(async (_s, h) => { asks.push(h); return true }, () => clock, (g, ms) => waits.push([clock + ms, g]))
  for (; clock < 1000; clock += 16) { q.hit(hit({ weapon: LASER_HIT, much: 0.016, fired: clock })); for (const w of waits.splice(0)) w[0] <= clock ? w[1]() : waits.push(w); await null }
  q.flush()
  assert.ok(asks.length <= 14 && asks.every((h) => h.length === 1), `${asks.length} asks in a second of it`)
  assert.ok(Math.abs(asks.flat().reduce((n, h) => n + h[11], 0) - 1.008) < 0.01)
}

// ── What it asks of the door ──
{
  // Half a minute of it over a line of 300 ms there and back, beside ten tellings a second of where one is: nothing is
  // refused, by what a visitor may fire in a second nor by how much may be under way, even all at once after a second's stall.
  const spree = async (what, { stall = false } = {}) => {
    let clock = 0, left = 40, refused = 0, most = 0, told = 0, seconds = 0; const waits = [], under = []
    const later = (f, ms) => waits.push([clock + ms, f])
    const q = shotQueue((shots, hits) => new Promise((ok) => {
      const held = stall && clock % 5000 > 4000 ? 5000 - clock % 5000 : 0
      most = Math.max(most, under.filter((t) => t > clock).length + 1); under.push(clock + 300 + held)
      later(() => { const cost = shotCost({ shots, hits }); if (left < cost) refused++; else { left -= cost; told += hits.length; seconds += hits.reduce((n, h) => n + h[11], 0) } }, 150 + held); later(() => ok(true), 300 + held)
    }), () => clock, later)
    for (; clock < 30_000; clock += 1000 / 60) {
      left = Math.min(40, left + 4 / 60)
      what(q, clock)
      for (const w of waits.splice(0).sort((a, b) => a[0] - b[0])) w[0] <= clock ? w[1]() : waits.push(w)
      await null; await null
    }
    return { refused, most, told, seconds, left }
  }
  const beam = (a) => [LASER, 0, 13, 0, Math.cos(a), 0, Math.sin(a), 1 / 60], on = (whom, t) => hit({ whom, weapon: LASER_HIT, much: 1 / 60, fired: t })
  const rifle = (q, t) => { if (Math.floor(t / 100) !== Math.floor((t - 1000 / 60) / 100)) q.fire([ROUND, 1, 0, 13, 0, 1, 0, 0, 200, 0], hit({ fired: t })) }
  const laser = (q, t) => { q.fire(beam(t / 300)); q.hit(on('bram', t)) }
  const swept = (q, t) => { q.fire(beam(t / 300)); q.hit(on(['bram', 'cleo'][Math.floor(t / 34) % 2], t)) }
  for (const [name, what] of [['a rifle', rifle], ['the laser swept about', laser], ['the laser from one to another and back', swept]]) for (const stall of [false, true]) {
    const r = await spree(what, { stall })
    assert.equal(r.refused, 0, `${name}${stall ? ' over a line that stalls' : ''}: ${r.refused} refused`)
    assert.ok(r.left > 20, `${name}: ${r.left.toFixed(0)} left of 40, so it could go on`)
    assert.ok(r.most <= HIT_UNANSWERED && HIT_UNANSWERED < INFLIGHT_MOST - 2, `${name}: ${r.most} under way`)
    if (!stall) assert.ok(what === rifle ? r.told > 290 : r.seconds > 28.5, `${name}: ${r.told} hits, ${r.seconds.toFixed(1)} s of laser told`)
  }
}

// ── Down, and the way back ──
assert.equal(actOf({ out: true, down: true }, null).f, DOWN | OUT, 'a page from before this sees one who is down')
assert.deepEqual(actTold({ f: DOWN | OUT }), { f: DOWN | OUT })
{
  // The world's own judge, places and hits, as world.mjs has them together: Ada at 0 and Bram at 200, who say where they are ten times a second.
  let t = NOW
  const folk = new Map(), alive = new Map(), places = honestPlaces()
  const harm = harms({ core: () => ({}), folk, alive, driver: () => null, ghostOf: () => 0, tell: () => {}, home: (by) => places.excused(by, t) })
  const judge = hitting({ folk, solid: (x, y) => y < 0, honest: (by) => places.honest(by, t), may: harm.may, strikes: harm.strikes, hurt: () => {}, woke: harm.woke })
  const page = { ada: { x: 0, travel: 1 }, bram: { x: 200, travel: 1 } }
  const goes = (ms) => { for (const end = t + ms; t < end;) { t += 100; for (const by in page) { const p = folk.get(by) ?? folk.set(by, { by, seat: false, yaw: 0 }).get(by), me = page[by]; p.at = [...places.heard(by, { from: p.at, to: [me.x, 0, 0], now: t, travel: me.travel })]; p.act = me.out ? { f: DOWN | OUT } : undefined; markHeard(p, t, t); judge.seen(p); judge.says(by, !!me.out, t) } harm.step(t) } }
  const jumps = (by, x) => { page[by].x = x; page[by].travel++ }, at = (by) => folk.get(by).at[0]
  const shoots = (by = 'ada', whom = 'bram') => { const from = [at(by), 13, 0], way = [Math.sign(at(whom) - at(by)), 0, 0]; return judge.judge(by, [hit({ whom, from, way, fired: t, seen: t - 100 })], t)[0] }
  /** Bram is knocked out by whatever `by` does, lies `ms`, and is at the hospital, 5 km off, or `back` in the street. */
  const falls = (by, ms, x) => { by?.(); page.bram.out = true; goes(ms); page.bram.out = false; jumps('bram', x); goes(200) }
  goes(31_000)
  // Alone at fault: the way to the hospital is not the travel that is theirs, and they are safe there.
  falls(null, 1500, 50_000)
  assert.equal(at('bram'), 50_000, 'the hospital has him'); assert.equal(harm.safe('bram', t), true, 'and he is safe there')
  jumps('bram', 200); goes(200)
  assert.equal(at('bram'), 200, 'and back at once by the map: that is his own'); jumps('bram', 50_000); goes(200); assert.equal(at('bram'), 200, 'once')
  page.bram.x = 200; goes(FRESH_AGAIN + 5000)
  // Shot: twice within twenty seconds, and safe both times, though he had travelled just before.
  jumps('ada', 30); goes(4000); jumps('bram', 400); goes(3500)
  assert.equal(shoots(), '')
  falls(null, 1500, 50_000)
  assert.equal(at('bram'), 50_000); assert.equal(harm.safe('bram', t), true)
  // Their page fades in for three seconds more. Safe all that while, and for five after.
  goes(2800); assert.equal(harm.safe('bram', t), true); harm.ask({ by: 'bram', back: true }, t); const woke = t
  goes(FRESH - 200); assert.equal(harm.safe('bram', t), true, 'five seconds from when he can walk'); goes(300); assert.equal(harm.safe('bram', t), false, `and no more (${t - woke} ms)`)
  harm.ask({ by: 'bram', back: true }, t); assert.equal(harm.safe('bram', t), false, 'nor by asking again')
  jumps('ada', 49_800); goes(3500)
  assert.equal(shoots(), '', 'Ada has come after him')
  harm.ask({ by: 'bram', back: true }, t); assert.equal(harm.safe('bram', t), false, 'hurt and not knocked out, he is not safe by saying that he is back')
  falls(null, 1500, 60_000)
  assert.ok(t - woke < FRESH_AGAIN, 'all within twenty seconds'); assert.equal(harm.safe('bram', t), true, 'knocked out again, he is safe again')
  // To be down for a moment is no knock-out.
  goes(FRESH + 100); jumps('ada', 59_800); goes(16_000)
  assert.equal(shoots(), ''); falls(null, 300, 60_000); assert.equal(harm.safe('bram', t), true, 'long after the last time, any fall does'); goes(FRESH)
  assert.equal(shoots(), ''); falls(null, 300, 60_000); assert.equal(harm.safe('bram', t), false, 'but one who is down for a moment was not knocked out')
}

// ── A real server ──
const dir = mkdtempSync(join(tmpdir(), 'player-hits-'))
const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
const people = []
try {
  const post = (path, body) => fetch(server.url + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }).then((r) => r.status)
  /** Someone at a page, ten times a second. */
  const person = (by, at) => { const p = { by, at }, say = () => post('/world/here', { by, name: by, at: [p.at[0], p.at[1] + 16.5, p.at[2]], yaw: 0, seq: Date.now(), ...(p.act ? { act: p.act } : {}) }).catch(() => {}), timer = setInterval(say, 100); p.say = say; say(); people.push(timer); return p }
  // Everything the world says, as a page reads it: each blow, and whoever was struck.
  const blows = [], told = [], struck = new Set(), reader = (await fetch(`${server.url}/world/stream?from=1000000`)).body.getReader()
  void (async () => {
    let held = Buffer.alloc(0)
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      held = Buffer.concat([held, value])
      let at = 0
      while (held.length - at >= 12 && held.length - at >= 12 + held.readUInt32LE(at + 8)) {
        const kind = held.readUInt32LE(at), size = held.readUInt32LE(at + 8)
        if (kind === HERE || kind === BLOW) { const m = JSON.parse(held.subarray(at + 12, at + 12 + size).toString()); if (kind === BLOW) blows.push(m); else { told.push(m); if (m.struck) struck.add(m.by) } }
        at += 12 + size
      }
      held = held.subarray(at)
    }
  })().catch(() => {})
  const y = 1500
  const bram = person('bram', [200, y, 0]), ada = person('ada', [0, y, 0])
  const cleo = person('cleo', [200, y, 100]), began = performance.now()
  const fire = async (more = {}, body = {}) => { const from = more.from ?? [0, y + 13, 0], to = more.to ?? [bram.at[0], y + 9, bram.at[2]]; return post('/world/ask', { by: 'ada', hits: [hit({ from, way: unit(to.map((v, i) => v - from[i])), fired: Date.now(), behind: 100, ...more.hit })], ...body }) }
  const lands = async (what, want, ...a) => { const had = blows.length; assert.equal(await fire(...a), 202, what); await wait(250); assert.equal(blows.length - had, want, `${what}: ${blows.length - had} blows`) }
  await wait(1000)
  await lands('at one just arrived', 0)
  await wait(5000)
  await lands('a fair hit', 1)
  assert.deepEqual(blows.at(-1), { by: 'bram', hit: { damage: { kind: 'weapon', speed: speedFor(HURTS[1].costs[1]) }, from: { x: 0, z: 0 } } }, 'from where it came, and how much')
  assert.ok(struck.has('bram'), 'every page is told that he was struck')
  await lands('with its round, as a page sends it', 1, {}, { shots: [[ROUND, 1, 0, y + 13, 0, 1, 0, 0, 200, 0]] })
  await lands('a page of the old build: its round alone', 0, {}, { hits: undefined, shots: [[ROUND, 1, 0, y + 13, 0, 1, 0, 0, 200, 0]] })
  await lands('1.5 m beside him', 0, { to: [200, y + 9, 15] })
  await lands('at one who is not there', 0, { hit: { whom: 'dora' } })
  await lands('at oneself', 0, { hit: { whom: 'ada' } })
  for (const bad of [[], [[1]], 'x', Array(HITS_MOST + 1).fill(hit()), [hit({ weapon: '__proto__' })], [hit({ fired: 'now' })]]) assert.equal(await post('/world/ask', { by: 'ada', hits: bad }), 400, JSON.stringify(bad).slice(0, 60))
  assert.equal(await post('/world/ask', `{"by":"ada","hits":[${'['.repeat(20_000)}`), 400)
  assert.equal(await post('/world/ask', JSON.stringify({ by: 'ada', hits: Array(60_000).fill(hit()) })), 400)
  // A wall of the owner's between them, and then none.
  const wall = [1, 160, ...Array.from({ length: 160 }, (_, i) => [195, 197, y + (i >> 3), (i & 7) - 4, 8]).flat()]
  assert.equal(await post('/world/ask', { by: 'owner', edit: wall, release: [196, y + 100, 0] }), 202)
  await wait(600)
  // (Three cells before him.)
  await lands('through a wall', 0)
  await lands('past its edge, where he looks round it', 1, { from: [0, y + 13, 9], to: [200, y + 9, 5] })
  // He is down: nobody hurts him, and he is seen to lie.
  bram.act = { f: DOWN | OUT }
  await wait(300)
  await lands('at one who is down', 0, { from: [0, y + 13, 9], to: [200, y + 3, 5] })
  // At the wheel of a car he is hit where he sits, standing and going, and not beside it.
  bram.act = undefined; bram.at = [610, 170, 4072]
  const seen = () => [...told].findLast((m) => m.by === 'bram')
  await wait(3500)
  const top = async (x, z) => (await (await fetch(`${server.url}/world/tops?x0=${x}&z0=${z}&x1=${x + 1}&z1=${z + 1}&y=400`)).json()).high[0]
  const ground = await top(610, 4072), dora = person('dora', [610, ground, 4192])
  const came = await post('/world/valet', { by: 'bram', id: 'valet-test0001', ...car('saloon'), spots: [[610, ground, 4072, 0], [670, ground, 4072, 0], [730, ground, 4072, 0]] })
  assert.equal(came, 202, 'his car comes')
  assert.ok(await post('/world/drive', { by: 'bram', id: 'valet-test0001', on: true }) < 300, 'and he gets in')
  await wait(800)
  const seat = seen()
  assert.equal(seat.riding, 'valet-test0001')
  ada.at = [seat.at[0] - 40, seat.at[1] + 60, seat.at[2] - 40]
  { const x = Math.round(seat.at[0]), z = Math.round(seat.at[2]) + 40; dora.at = [x, await top(x, z), z] }
  await wait(3500)
  const down = (more) => { const s = seen().at; return { from: [ada.at[0], ada.at[1] + 13, ada.at[2]], to: [s[0], s[1] + 6, s[2]], ...more } }
  await lands('at the wheel of a car that stands', 1, down())
  await lands('2 m beside it', 0, down({ to: [seat.at[0] + 20, seat.at[1] + 6, seat.at[2] - 20] }))
  // Dora takes the seat beside him and walks to its door: she is hit there, as she says she is on the way, and no longer after.
  assert.ok(await post('/world/drive', { by: 'dora', id: 'valet-test0001', on: true, seat: 'front' }) < 300, 'dora has the seat')
  dora.act = { c: ['valet-test0001', 1, 1, 0, 3] }; await wait(500)
  const doraAt = (at) => down({ to: [at[0], at[1] + 9, at[2]], hit: { whom: 'dora' } })
  assert.equal([...told].findLast((m) => m.by === 'dora').riding, 'valet-test0001')
  await lands('at a passenger on the way to the door', 1, doraAt(dora.at))
  await lands('1.5 m beside her', 0, doraAt([dora.at[0] + 15, dora.at[1], dora.at[2] - 15]))
  dora.act = undefined; await wait(1200)
  await lands('there, once she sits', 0, doraAt(dora.at))
  assert.ok(await post('/world/drive', { by: 'dora', id: 'valet-test0001', on: false }) < 300)
  // Going: he is hit where he is seen, as of then, and not where he was two seconds before, though a page says that it is so.
  const goes = setInterval(() => void post('/world/drive', { by: 'bram', id: 'valet-test0001', go: 1, turn: 0, rise: 0 }).catch(() => {}), 100); people.push(goes)
  await wait(2500)
  const then = seen(), far = Math.hypot(then.at[0] - seat.at[0], then.at[2] - seat.at[2])
  assert.ok(far > 40, `his car goes (${far.toFixed(0)} cells)`)
  ada.at = [then.at[0], then.at[1] + 80, then.at[2]]
  await wait(1200)
  const now = seen(), way = Math.hypot(now.at[0] - then.at[0], now.at[2] - then.at[2])
  assert.ok(way > 40, `and is still going (${way.toFixed(0)} cells more)`)
  await lands('at the wheel of a car that goes', 1, down({ hit: { seen: now.t } }))
  await lands('at where he was a second before', 0, { from: [ada.at[0], ada.at[1] + 13, ada.at[2]], to: [then.at[0], then.at[1] + 6, then.at[2]] })
  // Shot down there, he is not out of his seat yet: that he is down is told of him all the same, with the way out he may be on.
  bram.act = { f: DOWN | OUT, w: 'laser' }; await wait(300)
  assert.deepEqual([seen().riding, seen().act], ['valet-test0001', { f: DOWN | OUT }], 'down at the wheel')
  await lands('at one who is down at the wheel', 0, down())
  bram.act = undefined
  clearInterval(goes)
  // Back from the hospital: nobody has him first who waits there, from the moment he is up, and for no longer than he should be.
  ada.at = [0, y, 0]
  await wait(Math.max(700, 20_200 - (performance.now() - began)))
  const atCleo = { to: [200, y + 9, 100], hit: { whom: 'cleo' } }
  cleo.act = { f: DOWN | OUT }; await wait(300)
  await lands('at cleo, who is down', 0, atCleo)
  cleo.act = undefined; await cleo.say()
  await lands('at cleo, the moment she is up again', 0, atCleo)
  await wait(4000)
  await lands('and four seconds on', 0, atCleo)
  await wait(1000)
  await lands('and after five', 1, atCleo)
  console.log(`player-hits: shape, costs, ${Object.keys(HURTS).length} weapons' pace, a table of shots, the page's word, the way back and a server ok; a flood, a second: ${cheap.join(', ')}; at a runner, there and back in: ${says.join(', ')}`)
} finally { for (const timer of people) clearInterval(timer); server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
