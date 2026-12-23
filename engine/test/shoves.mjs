// What a car does to somebody at a page in a shared world (#2447): the world's own core and blows, no page, under a second.
// The page moves its own person's body, and the world has a ghost of them that stands still while a car is driven into it.
// Each of the core's steps then says anew how fast that would send them off. All of those were told and added up: a driver
// who got out at 184 cells a second was sent off at 1,839, and flew 529 m. One blow is one push.
//
//   node test/shoves.mjs
import { heldPushes, ONE_BLOW, shoves, THROWN_MOST } from '../rules/shoves.mjs'
import { blows } from '../rules/blows.mjs'
import { createLab, FLAT_STRIP, loadCar, openCore, PAD_Y } from './lib/drive-lab.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, prepend() {}, remove() {}, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { BODY, ON_FOOT, person } = await import('../page/person.ts')
const { createToldScratch, read } = await import('../page/told.ts')
const { numbers } = await import('../page/living.ts')

const module = openCore(), FRAME = 1000 / 60, along = (v) => Math.hypot(v[0], v[2])
const added = (pushes) => pushes.reduce((sum, p) => sum.map((c, a) => c + p.push[a]), [0, 0, 0])

/** A car at `speed` (cells a second) and somebody `ahead` of its middle and `aside`, who got out of it just now if it is `theirs`. What they are told in two seconds, and how far the car went. */
function runDown({ speed, ahead, aside = 0, theirs = false }) {
  const car = loadCar('hoshi_wrt'), lab = createLab(module, FLAT_STRIP), id = lab.spawn(car, [1000, PAD_Y + 3, 4000])
  lab.settle(id)
  let now = lab.step(id, 1)
  for (let i = 0; i < 1500 && now.speed < speed; i++) now = lab.step(id, 1)
  const from = now.pos[0], pushes = [], p = { by: 'one', name: 'One', at: [...now.pos], yaw: 0, riding: theirs ? 'car' : undefined }
  let ms = 0
  const blow = blows({ core: lab.core, folk: new Map([[p.by, p]]), tell() {}, post: (m) => { if (m.blow.push) pushes.push({ ms, push: m.blow.push }) }, told() {}, happen() {}, hear() {}, thing: () => 'car', bodyOf: () => id })
  if (theirs) { blow.seen(p, 0); p.riding = undefined }
  p.at = [now.pos[0] + ahead, PAD_Y, now.pos[2] + aside]
  for (let f = 0; f < 120; f++, ms += FRAME) {
    if (f % 6 === 0) blow.seen(p, ms)
    blow.track(ms)
    lab.core.living_drive(id, 0, 0, 0, 0, 0)
    const n = lab.core.bodies_advance(1 / 60)
    blow.heed(new Uint32Array(lab.core.memory.buffer, lab.core.bodies_words(), n).slice(), ms)
  }
  lab.core.living_drive(id, 0, 0, 0, 0, 0)
  return { v: now.speed, pushes, went: lab.step(id, 0).pos[0] - from }
}
/** How far those pushes send somebody whose own page moves them: `person.ts` as a shared world has it, over a core of its own (m along the ground, in 12 s). */
function flight(pushes) {
  const { core } = createLab(module, FLAT_STRIP), low = [1000, PAD_Y + 2, 4000], asks = []
  core.living_figure(...low, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT)
  new Float32Array(core.memory.buffer, core.edits_room(motor.length), motor.length).set(motor)
  core.living_motor(id, motor.length)
  const pose = { x: 100.2, y: low[1] / 10 + 1.65, z: 400.1, yaw: 0, pitch: -0.1 }
  const me = person({ send: (a) => asks.push(a), wake() {}, own: true, kind: () => 0, input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {} }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id, com: BODY.map((v) => v / 2) })
  me.heard({ figure: id, bodies: 1 }, made)
  const words = (at, n) => new Uint32Array(core.memory.buffer, at, n).slice()
  let first = null, last = null, next = 0
  for (let ms = -500; ms < 12000; ms += FRAME) {
    while (next < pushes.length && pushes[next].ms <= ms) me.push(pushes[next++].push)
    me.frame(1 / 60)
    for (const a of asks.splice(0)) {
      if (a.kick) core.living_kick(id, ...a.kick.speed)
      if (a.walk) core.living_walk(id, a.walk.heading, a.walk.go, a.walk.side, a.walk.rise, a.walk.jump ? 1 : 0)
    }
    const said = read(words(core.bodies_words(), core.bodies_advance(1 / 60))), at = core.bodies_draw_moves()
    const drawMoves = words(at, 2 + words(at, 2)[1]), move = said.moves.find((m) => m.id === id)
    me.heard({ step: true, steps: core.bodies_last_steps(), simDt: core.bodies_last_pose_dt(), poseHorizon: 0.1, bodies: 1, drawMoves }, said)
    if (move) { last = [...move.pos]; if (ms < 0) first = last }
  }
  return Math.hypot(last[0] - first[0], last[2] - first[2]) / 10
}

for (const speed of [56, 184]) {
  const { v, pushes } = runDown({ speed, ahead: 40 }), sum = added(pushes), far = flight(pushes)
  check(along(sum) > v * 0.7 && along(sum) < v * 1.05, `somebody a car drives into at ${v.toFixed(0)} cells a second is sent off at ${along(sum).toFixed(0)} in all (${pushes.length} told), and lands ${far.toFixed(0)} m off`)
}
{
  const other = runDown({ speed: 184, ahead: 60 }), own = runDown({ speed: 184, ahead: 60, theirs: true })
  check(own.pushes.length === 0 && other.pushes.length > 0, `the car they got out of is still coming when the world hears where they stand: it does not strike them (${own.pushes.length} pushes, ${other.pushes.length} for anybody else)`)
  check(own.went > 200, `and it rolls on past them (${(own.went / 10).toFixed(0)} m)`)
}
{
  const s = shoves(), hits = (from, v, n, t0, k = 0.92) => Array.from({ length: n }, (_, i) => s.more(from, [v * k ** i, 0, 0], t0 + i * 8)).filter(Boolean)
  check(added(hits('a', 184, 40, 0).map((push) => ({ push })))[0] === 184, 'the steps of one blow are one push')
  check(added(hits('b', 184, 1, 100).map((push) => ({ push })))[0] === 184, 'and somebody else’s is their own')
  check(s.more('a', [250, 0, 0], 200)?.[0] === 66, 'a harder step of it gives what they do not have yet')
  const side = s.more('a', [0, 0, 250], 210)
  check(side && Math.hypot(250 + side[0], side[2]) <= 250.01, 'from another side as well, they are no faster than the harder of the two')
  check(s.more('a', [184, 0, 0], 210 + ONE_BLOW)?.[0] === 184, 'and a blow after that is a new one')
}
{
  // The page has its own bound, whatever it is told.
  const held = heldPushes(), told = Array.from({ length: 46 }, (_, i) => held([184 * 0.92 ** i, 4, 0], i * 8)), sum = told.reduce((a, p) => a.map((c, k) => c + p[k]), [0, 0, 0])
  check(Math.abs(along(sum) - THROWN_MOST) < 0.01 && sum[1] === 46 * 4, `46 pushes of ${Math.round(184 * (1 - 0.92 ** 46) / 0.08)} in all send nobody faster along the ground than ${THROWN_MOST}, and up as before`)
  check(held([-100, 0, 0], 400)[0] === -100, 'one the other way is taken whole')
  check(held([400, 0, 0], 1400)[0] === 400, 'and a second later all of it is there again')
}
if (failures.length) { console.error(`shoves: ${failures.length} failed`); process.exit(1) }
console.log('shoves: ok')
