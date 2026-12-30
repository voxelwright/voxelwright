// What weapons fire in a shared world (#2447): the shape a page may send, how a trigger held down is folded into a few
// asks, what a visitor's shots may not break, and, against a real server, that a round opens a wall for everyone, a
// tyre goes flat and a car is dented whoever's it is. The rules by themselves first; no browser, no GPU.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shotCost, budgetOf } from '../../../engine/door.mjs'
import { FOLD, shotQueue } from '../../../engine/page/fired.ts'
import { CUT, DENT, FIRE, inHand, LASER, LASER_MOST, metAt, PANE, ROUND, seenShots, SHOTS_MOST, shotsTold, TYRE, WAVE } from '../../../engine/rules/shots.ts'
import { unharming } from '../../../engine/serve/blast-reach.ts'
import { sharedFire } from '../places/sf/main/combat-shared.ts'
import { friendsFire } from '../places/sf/main/friends-fire.ts'
import { serve } from '../../../engine/test/kit.mjs'

const round = (x = 0, flown = 40, after = 0) => [ROUND, 1, x, 205, 0.5, 1, 0, 0, flown, after]
// ── Shape ──
for (const good of [round(), [WAVE, 0, 200, 0, 40, 8, 24], [LASER, 0, 200, 0, 0, 0, 1, 0.25], [FIRE, 1, 2, 3], [TYRE, 'car', 3], [DENT, 'car', 1, 2, 3, 0, 1, 0, 38, 2400], [PANE, 'car', [2, 3]], [PANE, 'car', 4], [CUT, 1, 2, 3, 1, 3, 3]]) assert.notEqual(typeof shotsTold([good]), 'string', JSON.stringify(good))
for (const bad of [[], [99], 'x', null, [ROUND], round(NaN), round(Infinity), [ROUND, 3, 0, 0, 0, 1, 0, 0, 0, 0], [ROUND, 1, 0, 0, 0, 9, 0, 0, 0, 0], [ROUND, 1, 0, 0, 0, 0, 0, 0, 0, 0], [WAVE, 0, 0, 0, 400, 8, 24], [WAVE, 0, 0, 0, 40, 80, 24], [WAVE, 0, 0, 0, 40, 8, 9000], [LASER, 0, 0, 0, 0, 0, 1, 9], [TYRE, 'car', 1.5], [DENT, 'car', 1, 2, 3, 0, 1, 0, 9000, 1], [CUT, 1, 2], [CUT, 1.5, 2, 3], [CUT, 0, 0, 0, 500, 0, 0], [round()]]) assert.equal(typeof shotsTold([bad]), 'string', JSON.stringify(bad))
assert.equal(typeof shotsTold(Array(SHOTS_MOST + 1).fill(round())), 'string', 'too many at once')
assert.equal(typeof shotsTold(Array(4).fill([LASER, 0, 0, 0, 0, 0, 1, 0.25])), 'string', 'more laser than there was time for')
assert.ok(inHand([round(200)], [0, 200, 0]) && !inHand([round(900)], [0, 200, 0]), 'a round leaves from where whoever fires it is')
assert.deepEqual(seenShots([round(), [TYRE, 'car', 1], [LASER, 0, 200, 0, 0, 0, 1, 0.25]]).map((s) => s[0]), [ROUND, LASER])
// ── Seen and heard once ──
{
  // Another page is told of a shot twice: by the person who fires (friends-fire.ts) and by what the round did (combat-shared.ts). Each effect is one's or the other's.
  const n = {}, count = (name) => () => { n[name] = (n[name] ?? 0) + 1 }
  const ears = { gunshot: count('bang'), rocketLaunch: count('launch'), reload: count('reload'), bulletImpact: count('landed'), bulletCrack: count('passing') }
  const combat = { addTracer: count('streak'), addBeam: count('beam') }, wall = { pos: [40, 205, 0.5], normal: [-1, 0, 0], dist: 40, material: 8, hard: true }, far = {}
  sharedFire({ far, eye: () => [20, 205, 8], combat: () => combat, ears: () => ears, meets: () => wall, spark: count('sparks'), dust: count('dust'), mark: count('mark') })
  const deed = friendsFire({ smoke: () => ({ glint: count('flash') }), combat: () => combat, ears: () => ({ combat: ears }), trace: () => wall })
  deed({ kind: 'shot', tool: 'ak47', at: [0, 205, 0.5], way: [1, 0, 0] }, 1)
  far.onshots({ by: 'Ada', shots: [round()] })
  await new Promise((ok) => setTimeout(ok, 20))
  assert.deepEqual(n, { flash: 1, streak: 1, bang: 1, sparks: 1, dust: 1, mark: 1, landed: 1 }, 'a friend\'s round is one flash, one streak, one bang and one landing')
  for (const k in n) delete n[k]
  deed({ kind: 'shot', tool: 'rocket', at: [0, 205, 0.5], way: [1, 0, 0] }, 1)
  assert.deepEqual(n, { flash: 1, streak: 1, launch: 1 }, 'a friend\'s rocket flies once')
}
// ── What it costs ──
assert.equal(budgetOf({ shots: [round()] }), 'shot')
assert.ok(shotCost({ shots: Array(4).fill(round()) }) * (1000 / FOLD) <= 4, 'the fastest gun, held down, is within what one visitor may break in a second')
for (const v of [undefined, null, 7, 'x', {}, [null], Array(1e5).fill(1)]) { const n = shotCost({ shots: v }); assert.ok(n >= 0.25 && n <= 12, `${typeof v} costs ${n}`) }
// ── Folded ──
{
  let t = 0; const waits = [], sent = [], later = (f, ms) => waits.push([t + ms, f]); let answer = () => {}
  const run = (to, each) => { for (; t < to; t += 5) { each?.(); for (const w of waits.splice(0)) w[0] <= t ? w[1]() : waits.push(w) } }
  const q = shotQueue((s) => { sent.push([t, s]); return new Promise((ok) => { answer = ok }) }, () => t, later)
  q.fire(round())
  assert.equal(sent.length, 1, 'the first shot goes at once')
  // Nobody answers, and the trigger stays down for ten seconds at 800 a minute.
  let n = 0; run(10_000, () => { if (t % 75 === 0) { n++; q.fire(round()) } })
  assert.ok(sent.length >= 4 && sent.length <= 41, `${sent.length} asks in ten seconds`)
  assert.ok(sent.every(([, s]) => s.length <= SHOTS_MOST && typeof shotsTold(s) !== 'string'))
  answer(false)
  const all = []; const fast = shotQueue(async (s) => { all.push(...s); return true }, () => t, later)
  t = 20_000; for (; t < 30_000; t += 5) { if (t % 75 === 0) fast.fire(round()); for (const w of waits.splice(0)) w[0] <= t ? w[1]() : waits.push(w); await null }
  fast.flush()
  assert.equal(all.length, 133, 'answered in time, every round is told')
  assert.ok(fast.stats.asks <= 42 && fast.stats.dropped === 0, `${fast.stats.asks} asks, ${fast.stats.dropped} let go`)
  const beam = []; const laser = shotQueue(async (s) => { beam.push(s); return true }, () => t, later)
  for (let end = t + 2000; t < end; t += 16) { const a = t / 900; laser.fire([LASER, 0, 200, 0, Math.cos(a), 0, Math.sin(a), 0.016]); for (const w of waits.splice(0)) w[0] <= t ? w[1]() : waits.push(w); await null }
  assert.ok(beam.length <= 10 && beam.every((s) => s.length <= 6 && typeof shotsTold(s) !== 'string'), 'a laser swept round is a few lines an ask')
  assert.ok(Math.abs(beam.flat().reduce((s, x) => s + x[7], 0) - 2) < 0.4, 'and burns as long as it was held')
  assert.ok(LASER_MOST > FOLD / 1000)
}
// ── What others built ──
const house = [{ by: 'bram', box: [100, 200, -5, 120, 220, 5] }], car = [{ ...house[0], lives: true }]
assert.equal(metAt({ from: [0, 205, 0], way: [1, 0, 0], far: 8000 }, house[0].box, 0), 100)
assert.equal(metAt({ from: [0, 205, 0], way: [-1, 0, 0], far: 8000 }, house[0].box), Infinity)
assert.deepEqual(unharming([[WAVE, 60, 205, 0, 40, 8, 24], [FIRE, 80, 205, 0], [CUT, 101, 205, 0], [CUT, 40, 205, 0], round()], 'ada', house), { shots: [[CUT, 40, 205, 0], round()], guard: { 1: 98 } })
assert.equal(unharming([round()], 'ada', car).guard, undefined, 'a car stops no round')
assert.equal(unharming([round()], 'bram', house).guard, undefined, 'nor does what is their own')

// ── A real server ──
const dir = mkdtempSync(join(tmpdir(), 'weapon-shots-'))
const server = await serve('/dev/null', ['--world', join(dir, 'world.log')])
try {
  const post = (body) => fetch(server.url + '/world/ask', { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status)
  const at = [0, 210, 0], as = { things: 4, cells: 1e6, at, reach: 1200 }, ada = (...shots) => post({ as, by: 'ada', shots })
  const kind = (x, y, z) => fetch(`${server.url}/world/at?x=${x}&y=${y}&z=${z}`).then((r) => r.json()).then((r) => r.kind)
  const things = () => fetch(server.url + '/world/things').then((r) => r.json()).then((r) => r.things ?? r)
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (f, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (await f()) return true; return false }
  // A brick wall of nobody's (the owner's own hand), 40 cells off, high over the ground.
  const wall = (x, more = {}) => ({ by: 'owner', edit: [1, 160, ...Array.from({ length: 160 }, (_, i) => [x, x + 2, 1200 + (i >> 4), (i & 15) - 8, 8]).flat()], release: [x, 1400, 0], ...more })
  assert.equal(await post(wall(40)), 202)
  assert.ok(await until(async () => (await kind(40, 1205, 0)) === 8), 'the wall stands')
  const high = { as: { ...as, at: [0, 1205, 0] }, by: 'ada' }, shoot = (...shots) => post({ ...high, shots })
  const left = async () => { let n = 0; for (let y = 1200; y < 1210; y++) for (let z = -8; z < 8; z++) if (await kind(40, y, z)) n++; return n }
  assert.equal(await shoot(...Array.from({ length: 4 }, (_, i) => [ROUND, 1, 0, 1205.5, i * 2 - 3.5, 1, 0, 0, 40, i * 100])), 202)
  const holed = await until(async () => (await left()) < 160)
  assert.ok(holed, `rounds open a wall (${await left()} of 160 cells of its face left)`)
  assert.equal(await shoot([ROUND, 1, 900, 1205.5, 0, 1, 0, 0, 40, 0]), 403, 'not from where they are not')
  assert.equal(await shoot([ROUND, 1, 0]), 400)
  // The same wall, someone's own: the round is let go, and the wall behind a wall of nobody's is safe too.
  const thing = (id, x) => ({ by: 'bram', thing: { id, name: id, at: [x + 1, 1200, 0], size: [2, 10, 16], facing: 'north' } })
  assert.equal(await post(wall(-40, thing('brams', -40))), 202)
  assert.ok(await until(async () => (await kind(-39, 1205, 0)) === 8))
  assert.equal(await shoot(...Array(8).fill([ROUND, 6, 0, 1205.5, 0.5, -1, 0, 0, 38, 0])), 202)
  await wait(1200)
  let whole = 0; for (let y = 1200; y < 1210; y++) for (let z = -8; z < 8; z++) if (await kind(-39, y, z)) whole++
  assert.equal(whole, 160, "what Bram built stands as it stood")
  // Bram's car: Ada flattens a tyre and dents it.
  const foot = (x, z) => ({ at: [x, 0, z], reach: 3, spring: 60, damp: 8, wheel: true })
  const motor = { front: 0, grip: 1.3, power: 60, top: 100, steer: 0.5, hover: 0, lift: 0, upright: 1, turns: 0, jump: 0, tough: 1000, feet: [foot(3, 2), foot(20, 2), foot(3, 9), foot(20, 9)] }
  const floor = 1 + Math.max(...await Promise.all([60, 72, 84].flatMap((x) => [0, 12].map((z) => fetch(`${server.url}/world/at?x=${x}&y=0&z=${z}`).then((r) => r.json()).then((r) => r.ground)))))
  const rows = []; for (let y = 0; y < 8; y++) for (let z = 0; z < 12; z++) rows.push([60, 84, floor + 3 + y, z, 12])
  assert.equal(await post({ by: 'bram', edit: [1, rows.length, ...rows.flat()], release: [60, floor + 3, 0], thing: { id: 'car', name: 'car', at: [72, floor + 3, 6], size: [24, 8, 12], facing: 'north', controls: { scheme: 'drive', motor } } }), 202)
  const damage = async () => (await things()).find((t) => t.id === 'car')?.controls?.damage
  await wait(1500)
  const pose = (({ at, controls }) => controls.rest?.at ?? at)((await things()).find((t) => t.id === 'car'))
  assert.equal(await ada([DENT, 'car', pose[0], pose[1] + 1, pose[2], 0, 1, 0, 38, 2400], [TYRE, 'car', 1]), 202)
  assert.ok(await until(async () => (await damage())?.impacts?.length >= 1), 'the dent is in the car for everyone')
  assert.ok(await until(async () => ((await damage())?.tire_punctured ?? 0) & 2), 'and its tyre is flat')
  const had = (await damage()).impacts.length
  assert.equal(await ada([DENT, 'car', pose[0] + 250, pose[1], pose[2], 0, 1, 0, 38, 2400], [DENT, 'nobody', 0, 200, 0, 0, 1, 0, 38, 2400]), 202)
  await wait(400)
  assert.equal((await damage()).impacts.length, had, 'a dent beside the car is no dent')
  console.log(`weapon-shots: shape, cost, folding, what others built, and a server's walls, tyre and dent ok (${160 - await left()} of 160 cells shot out)`)
} finally { server.stop(); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
