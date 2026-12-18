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
const DT = 1 / 55, RUN = 45

/**
 * Someone put down in the street at (x, z), facing `yaw`, who holds W and Shift throughout. The step asked at `holdAt`
 * seconds is answered `hold` seconds late; every other one by the next frame. `wall`: cells put in both worlds.
 */
const run = async ({ x, z, yaw, holdAt = 1, hold = 3.9, seconds = 7, wall = null, jumpAt = Infinity, keys = () => ['KeyW', 'ShiftLeft'] }) => {
  const [page, mover] = await Promise.all([0, 1].map(async () => (await WebAssembly.instantiate(wasm, {})).exports))
  const tell = (c, words) => { const at = c.edits_room(words.length); new Int32Array(c.memory.buffer, at, words.length).set(words); c.world_edit(-1) }
  if (wall) for (const c of [page, mover]) tell(c, wall)
  const floor = page.ground_at(x, z)
  const pose = { x: x / 10, y: (floor + 17) / 10, z: z / 10, yaw, pitch: -0.1 }
  let now = 0, key = null
  const queue = [], rows = []
  const me = person({ send: (a) => queue.push(a), wake() {}, own: false, kind: (a, b, c) => page.world_kind(a, b, c), input: { held: (k) => keys(now).includes(k), turn: () => [0, 0], stick: [0, 0], push: (m) => { key = m.key; return () => {} } }, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true)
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
  let out = false, owed = 0, freeAt = 0, held = false, jumped = false
  while (now < seconds) {
    // The worker: first in, first out, and nothing of it while it is held.
    while (queue.length && now >= freeAt) {
      const a = queue.shift()
      if (a.tick !== undefined && !held && now >= holdAt) { held = true; freeAt = now + hold; queue.unshift(a); break }
      const answer = work(a)
      if (!answer) continue
      if (answer.step) out = false
      const told = read(answer.words)
      me.heard(answer, told)
      if (answer.step) for (const m of read(answer.drawMoves).moves) if (m.id === me.id) me.drawn(m.pos, answer.simDt, answer.poseHorizon)
    }
    now += DT
    if (now >= jumpAt && !jumped) { jumped = true; key('Space') }
    me.frame(DT)
    // The bridge's `fallOn`: one step out at a time, a tenth of a second at the most, and another owed.
    owed = Math.min(owed + DT, 0.2)
    if (!out && me.id) { const tick = Math.min(owed, 0.1); owed -= tick; out = true; me.asked(owed); queue.push({ tick }) }
    const f = me.feet
    if (f) rows.push({ t: now, at: [...f.at], drawn: [...me.figure.at], held: now < freeAt })
  }
  return { rows, floor, core: page, mover, me }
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
console.log('foot-late: ok')
