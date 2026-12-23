// Someone on foot goes on walking while the mover is held by a big cut or fall (#1924, report bf7a12a3: 3.9 s under W and
// Shift and not a step taken). The page's person.ts against the built core in the procedural city: one core is the page's
// world and one the mover's, whose answer to a step is held for as long as the report's was. No GPU and no browser; no
// clock but the test's own.
//   node engine/test/foot-late.mjs      (after npm run core)
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stub(), querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { person } = await import('../page/person.ts')
const { read } = await import('../page/told.ts')

const engine = new URL('..', import.meta.url).pathname
const wasm = await WebAssembly.compile(readFileSync(join(engine, 'page/core.wasm')))
const hud = { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }
const DT = 1 / 55, RUN = 70

/**
 * Someone put down in the street at (x, z), facing `yaw`, who holds W and Shift throughout. The step asked at `holdAt`
 * seconds is answered `hold` seconds late; every other one by the next frame. `wall`: cells put in both worlds.
 */
const run = async ({ x, z, yaw, holdAt = 1, hold = 3.9, seconds = 7, wall = null, jumpAt = Infinity, up = 0, pushAt = Infinity, push = [0, 60, 0], head = false, hitches = [], nudged = () => false, keys = () => ['KeyW', 'ShiftLeft'] }) => {
  const [page, mover] = await Promise.all([0, 1].map(async () => (await WebAssembly.instantiate(wasm, {})).exports))
  const tell = (c, words) => { const at = c.edits_room(words.length); new Int32Array(c.memory.buffer, at, words.length).set(words); c.world_edit(-1) }
  if (wall) for (const c of [page, mover]) tell(c, wall)
  const floor = page.ground_at(x, z)
  const pose = { x: x / 10, y: (floor + 17 + up) / 10, z: z / 10, yaw, pitch: -0.1 }
  let now = 0, key = null
  const queue = [], rows = []
  const me = person({ send: (a) => queue.push(a), wake() {}, own: false, kind: (a, b, c) => page.world_kind(a, b, c), input: { held: (k) => keys(now).includes(k), turn: () => [0, 0], stick: [0, 0], push: (m) => { key = m.key; return () => {} } }, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true)
  // (In the head's view the keys are forward and aside of where it looks; from behind it turns to go there.)
  if (head) me.view = 'head'
  const words = (n) => new Uint32Array(mover.memory.buffer, mover.bodies_words(), n).slice()
  const view = (T, at, n) => new T(mover.memory.buffer, at, n).slice()
  const numbers = (id, list) => { const at = mover.edits_room(list.length); new Float32Array(mover.memory.buffer, at, list.length).set(list); mover.living_motor(id, list.length) }
  // What mover.ts does with the asks of a person, in its order.
  const work = (a) => {
    if (a.figure) { const { low, size, motor } = a.figure, n = mover.living_figure(...low, ...size), w = words(n), figure = mover.living_last(); numbers(figure, motor); return { words: w, figure, bodies: mover.bodies_count() } }
    if (a.walk) mover.living_walk(a.walk.id, a.walk.heading, a.walk.go, a.walk.side, a.walk.rise, a.walk.jump ? 1 : 0)
    if (a.motor) numbers(a.motor.id, a.motor.numbers)
    if (a.ways) mover.living_ways(a.ways.id, a.ways.fall, a.ways.climb)
    if (a.down) mover.living_down(a.down.id, ...a.down.way, a.down.cling ? 1 : 0)
    if (a.kick) mover.living_kick(a.kick.id, ...a.kick.speed)
    if (a.place) mover.living_place(a.place.id, ...a.place.at, ...a.place.rot)
    if (a.tick === undefined) return null
    const n = mover.bodies_advance(a.tick), w = words(n), at = mover.bodies_draw_moves()
    return { step: true, words: w, steps: mover.bodies_last_steps(), steppedSeconds: mover.bodies_last_dt(), simDt: mover.bodies_last_pose_dt(), poseHorizon: mover.bodies_pose_horizon(), drawMoves: view(Uint32Array, at, 2 + view(Uint32Array, at, 2)[1]), bodies: mover.bodies_count() }
  }
  let out = false, owed = 0, freeAt = 0, held = false, jumped = false, pushed = false
  let places = 0
  while (now < seconds) {
    // (A frame of the page's own that is long: at most 0.1 s of it is played, `createFrameTicks`, and no answer is heard in it.)
    const hitch = hitches.some((h) => now < h && now + DT >= h), dt = hitch ? 0.1 : DT
    // The worker: first in, first out, and nothing of it while it is held.
    while (!hitch && queue.length && now >= freeAt) {
      const a = queue.shift()
      if (a.place) places++
      if (a.tick !== undefined && !held && now >= holdAt) { held = true; freeAt = now + hold; queue.unshift(a); break }
      const answer = work(a)
      if (!answer) continue
      if (answer.step) out = false
      const told = read(answer.words)
      me.heard(answer, told)
      if (answer.step) for (const m of read(answer.drawMoves).moves) if (m.id === me.id) me.drawn(m.pos, answer.simDt, answer.poseHorizon)
    }
    now += dt
    if (now >= jumpAt && !jumped) { jumped = true; key('Space') }
    if (now >= pushAt && !pushed) { pushed = true; me.push(push) }
    if (nudged(now)) me.push([0.1, 0, 0])
    me.frame(dt)
    // The bridge's `fallOn`: one step out at a time, a tenth of a second at the most, and another owed.
    owed = Math.min(owed + dt, 0.2)
    if (!out && me.id) { const tick = Math.min(owed, 0.1); owed -= tick; out = true; me.asked(owed); queue.push({ tick }) }
    const f = me.feet
    if (f) rows.push({ t: now, canopy: me.canopy, offered: me.canOpenCanopy, at: [...f.at], drawn: [...me.figure.at], held: now < freeAt })
  }
  return { places, rows, floor, core: page, mover, me }
}
const far = (a, b) => Math.hypot(a.at[0] - b.at[0], a.at[2] - b.at[2])
const between = (rows, from, to) => rows.filter((r) => r.t >= from && r.t < to)
/** The longest the feet stood still (s). */
const still = (rows) => { let longest = 0, since = rows[0].t; for (let i = 1; i < rows.length; i++) { if (far(rows[i], rows[i - 1]) > 0.05) since = rows[i].t; longest = Math.max(longest, rows[i].t - since) } return longest }
const leap = (rows) => Math.max(...rows.slice(1).map((r, i) => Math.hypot(...r.drawn.map((v, a) => v - rows[i].drawn[a]))))

// A street of the procedural city with a clear way along x.
const STREET = { x: 600, z: 4070, yaw: Math.PI / 2 }
{
  const { rows } = await run(STREET)
  const during = rows.filter((r) => r.held), went = far(during[0], during.at(-1)), stood = still(between(rows, 0.8, 7))
  console.log(`held 3.9 s: went ${(went / 10).toFixed(1)} m meanwhile, stood still ${(stood * 1000).toFixed(0)} ms at the most, drawn on by ${(leap(between(rows, 0.8, 7)) / 10).toFixed(2)} m a frame at the most`)
  assert.ok(stood < 0.1, `the feet stood still for ${stood.toFixed(2)} s under W and Shift`)
  assert.ok(went > 0.9 * RUN * 3.9, `went ${went.toFixed(1)} cells in 3.9 s, and runs ${RUN} a second`)
  assert.ok(went < 1.05 * RUN * 3.9, `went ${went.toFixed(1)} cells in 3.9 s: faster than a run`)
  // Given back to the core it is not seen to jump, and goes on at a run.
  assert.ok(leap(between(rows, 0.8, 7)) < 3 * RUN * DT, 'drawn at one place and the next frame at another')
  const after = between(rows, 5.5, 7)
  assert.ok(far(after[0], after.at(-1)) > 0.85 * RUN * 1.45, 'the core walks it on from where the page left it')
}
// Standing still, nothing is taken for walking; and a core that answers in time keeps the body.
{
  const { rows } = await run({ ...STREET, keys: () => [] })
  assert.ok(far(between(rows, 1, 2)[0], rows.at(-1)) < 1, 'one who stands is not walked anywhere')
}
// Stopped by a wall, and let round nothing: the page holds the body to what stands.
{
  const x = STREET.x + 120, floor = 200
  const cells = []
  for (let y = -40; y < floor; y++) for (let z = STREET.z - 60; z < STREET.z + 60; z += 1) cells.push([y, z])
  const core = (await WebAssembly.instantiate(wasm, {})).exports, base = core.ground_at(STREET.x, STREET.z)
  const rowsOf = cells.flatMap(([y, z]) => [x, x + 4, base + y, z, 8 | (30 << 8)])
  const { rows } = await run({ ...STREET, wall: [1, cells.length, ...rowsOf] })
  const most = Math.max(...rows.map((r) => r.at[0]))
  assert.ok(most <= x - 2 + 0.5 && most > x - 6, `up to the wall at ${x} and not into it (${most.toFixed(1)})`)
}
// A jump asked while the core is held is made then, and comes down again.
{
  const { rows } = await run({ ...STREET, jumpAt: 2 })
  const during = between(rows, 2, 3), up = Math.max(...during.map((r) => r.at[1])) - during[0].at[1], end = between(rows, 3, 4)[0].at[1]
  assert.ok(up > 5 && up < 10, `jumped ${up.toFixed(1)} cells`)
  assert.ok(Math.abs(end - during[0].at[1]) < 3, 'and came down')
}
// A long frame of the page's own is not a late mover: the core keeps the body, and a jump in it is made once.
{
  const hitches = [2, 2.3, 3.007], { rows, places } = await run({ ...STREET, hold: 0, seconds: 5, hitches })
  assert.ok(places === 0 && still(between(rows, 1, 5)) < 0.15, `put back ${places} times for three long frames`)
  const jumped = await run({ ...STREET, hold: 0, seconds: 5, hitches, jumpAt: 2, keys: () => [] }), all = between(jumped.rows, 1.9, 5)
  const up = Math.max(...all.map((r) => r.at[1])) - all[0].at[1]
  assert.ok(jumped.places === 0 && up > 5 && up < 10, `jumped ${up.toFixed(1)} cells in a long frame`)
}
const height = (rows) => Math.max(...rows.map((r) => r.at[1])) - rows[0].at[1]
// A jump is made once and soon whenever it is asked: just before the step that is late, between that and the page's taking the
// body over, and as the core is given it back (lost, 4 s late and cut short, as the review of #1924 found them).
// (Stood still: the street climbs, and a run up it looks like a leap.)
for (const jumpAt of [0.93, 0.95, 0.965, 0.98, 0.995, 1.04, 4.86, 4.9, 4.92, 4.95]) {
  const { rows } = await run({ ...STREET, jumpAt, keys: () => [] })
  const from = jumpAt - 0.05, soon = height(between(rows, from, jumpAt + 0.6)), later = height(between(rows, jumpAt + 1, 7))
  assert.ok(soon > 5 && soon < 10, `a jump at ${jumpAt} s went up ${soon.toFixed(2)} cells`)
  assert.ok(later < 3, `a jump at ${jumpAt} s was made again later (${later.toFixed(2)} cells)`)
  // (The first step after the hold goes on 0.1 s at once, 6 cells of a jump; eased, under 4 of them are seen in one frame.)
  assert.ok(leap(between(rows, 0.8, 7)) < 4, `a jump at ${jumpAt} s: drawn at one place and the next frame at another`)
}
// So is a push, whoever has the body.
{
  const asUsual = height(between((await run({ ...STREET, hold: 0, pushAt: 2, keys: () => [] })).rows, 1.95, 3))
  assert.ok(asUsual > 12, `a push of 60 goes up ${asUsual.toFixed(1)} cells`)
  for (const pushAt of [0.93, 0.95, 0.965, 0.98, 0.995, 1.04, 2, 4.9, 4.92, 4.95]) {
    const { rows } = await run({ ...STREET, pushAt, keys: () => [] })
    const up = height(between(rows, pushAt - 0.05, pushAt + 1)), later = height(between(rows, pushAt + 1.6, 7))
    assert.ok(Math.abs(up - asUsual) < 0.25 * asUsual && later < 3, `a push at ${pushAt} s went up ${up.toFixed(1)} cells and ${later.toFixed(1)} later, and ${asUsual.toFixed(1)} from the core`)
  }
}
// Forward and aside at once is no faster than forward.
{
  const { rows } = await run({ ...STREET, hold: 3, seconds: 4, head: true, keys: () => ['KeyW', 'KeyD', 'ShiftLeft'] })
  const held = between(rows, 1.5, 2.5), pace = far(held[0], held.at(-1)) / (held.at(-1).t - held[0].t)
  assert.ok(pace > 0.9 * RUN && pace < 1.05 * RUN, `went ${pace.toFixed(1)} cells a second forward and aside, and runs ${RUN}`)
}
// From high over the street it falls, the faster the longer.
{
  const { rows } = await run({ ...STREET, up: 800, keys: () => [], hold: 3 })
  const at = (t) => between(rows, t, 9)[0].at[1], first = at(1.5) - at(2), next = at(2) - at(2.5)
  assert.ok(first > 20 && next > first + 10, `80 m up it fell ${first.toFixed(1)} cells in half a second and then ${next.toFixed(1)}`)
}
// A canopy opened while the core is held is opened where the fall has got to.
{
  const { rows } = await run({ ...STREET, up: 350, keys: () => [], jumpAt: 2.5 })
  assert.ok(rows.at(-1).canopy || rows.some((r) => r.canopy), 'the canopy opened')
  const rose = Math.max(...rows.slice(1).map((r, i) => r.at[1] - rows[i].at[1]))
  assert.ok(rose < 3, `opening a canopy it was ${rose.toFixed(1)} cells higher the next frame`)
}
// And pushed all the while it is the core's again as soon as that answers: it comes down under its canopy.
{
  const { rows } = await run({ ...STREET, up: 350, keys: () => [], jumpAt: 2.5, seconds: 6.5, nudged: (t) => t > 2.5 && t < 6 })
  const fell = between(rows, 5.1, 5.9), by = fell[0].at[1] - fell.at(-1).at[1]
  assert.ok(by > 5, `pushed while it waited, it came down ${by.toFixed(1)} cells in 0.8 s after the core was free`)
}
// A parachute is offered on a drop of a storey (3 m) or more, and by nothing less (#2405): not a jump, not a garden wall jumped off.
{
  const quiet = { ...STREET, hold: 0, seconds: 3, keys: () => [] }, offered = async (o) => (await run({ ...quiet, ...o })).rows.filter((r) => r.offered).length
  assert.equal(await offered({ jumpAt: 1.5 }), 0, 'offered in a jump on the level')
  assert.equal(await offered({ up: 25 }), 0, 'offered on a drop of 2.5 m')
  assert.ok(await offered({ up: 45 }) * DT > 0.4, 'offered on a drop of 4.5 m')
  assert.ok(await offered({ up: 200 }) * DT > 1, 'offered on a drop of 20 m')
  assert.ok(await offered({ pushAt: 1.5, push: [0, 130, 0] }) > 0, 'offered to one thrown 8 m up')
  // A block under the feet, run and jumped off: 2.5 m of it is no storey, though the jump is 3.2 m over the street; 4 m is.
  const core = (await WebAssembly.instantiate(wasm, {})).exports, base = core.ground_at(STREET.x, STREET.z)
  for (const [high, storey] of [[25, false], [40, true]]) {
    const rowsOf = []
    for (let y = 0; y < high; y++) for (let z = STREET.z - 15; z < STREET.z + 15; z++) rowsOf.push(STREET.x - 20, STREET.x + 60, base + y, z, 8 | (30 << 8))
    const o = { ...quiet, up: high, wall: [1, rowsOf.length / 5, ...rowsOf], seconds: 4, keys: (t) => t > 0.5 ? ['KeyW', 'ShiftLeft'] : [] }
    const { rows } = await run({ ...o, jumpAt: 1.6 }), stood = between(rows, 0.4, 0.5)[0].at[1], end = rows.at(-1).at[1]
    assert.ok(stood - end > high - 12, `it went off the block (${stood.toFixed(1)} to ${end.toFixed(1)})`)
    assert.equal(rows.some((r) => r.offered), storey, `jumped off a block of ${high / 10} m`)
  }
  // Wherever it is offered it opens, down to the last of it.
  const last = (await run({ ...quiet, up: 45 })).rows.filter((r) => r.offered).at(-1).t
  assert.ok((await run({ ...quiet, up: 45, jumpAt: last })).rows.some((r) => r.canopy), 'offered, and did not open')
}
console.log('foot-late: ok')
