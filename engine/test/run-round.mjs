// Somebody at a run who meets a small thing on the pavement goes round it (#2590). With W held they stood against a planter, a
// post or a crate of a shop's goods for as long as the key was held, since nothing of a run straight at its side is left; and at
// a sprint they went straight through what is no cell of the world (`footPushOut` says it). A wall and the flank of a car still
// stop them, and a stoop is run up, not round. The page's person over a core of its own, with W held and nothing else.
//
//   node test/run-round.mjs
import { createLab, FLAT_STRIP, openCore, PAD_Y } from './lib/drive-lab.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const stub = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, append() {}, prepend() {}, remove() {}, replaceChildren() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: stub, querySelectorAll: () => [] })
globalThis.document ??= { documentElement: stub(), head: stub(), body: stub(), createElement: stub, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
globalThis.window ??= globalThis
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { BODY, ON_FOOT, person } = await import('../page/person.ts')
const { createToldScratch, read } = await import('../page/told.ts')
const { numbers } = await import('../page/living.ts')

const module = openCore(), AHEAD = 60, Z = 4001

/** What keeps feet out of a box, as `neighborhood.pushOutPlayer` does it: `[x, z, halfWidth, halfDepth]`, cells. */
const boxes = (all) => (x, _y, z, radius, out) => {
  let px = x, pz = z
  for (const [cx, cz, hw, hd] of all) {
    const dx = px - cx, dz = pz - cz, ex = dx - Math.max(-hw, Math.min(hw, dx)), ez = dz - Math.max(-hd, Math.min(hd, dz)), off = Math.hypot(ex, ez)
    if (off >= radius) continue
    if (off > 0) { px += ex * (radius / off - 1); pz += ez * (radius / off - 1) } else if (hw - Math.abs(dx) < hd - Math.abs(dz)) px += (hw - Math.abs(dx) + radius) * (dx < 0 ? -1 : 1)
    else pz += (hd - Math.abs(dz) + radius) * (dz < 0 ? -1 : 1)
  }
  if (px === x && pz === z) return null
  out[0] = px - x; out[1] = 0; out[2] = pz - z
  return out
}
/** Runs along +x for `seconds`. `things` stand in the way, from where they set out; `wall`: cells too, `[x0, x1, z0, z1, high]`.
 * `lives`: cars the core has as well, which put nobody aside here: struck, shot at or left standing. */
export function runs({ things = [], cars = [], lives = [], wall = [], seconds = 4, keys = ['KeyW'], dt = 1 / 60 }) {
  const { core } = createLab(module, [...FLAT_STRIP, ...wall.map(([x0, x1, z0, z1, high = 30]) => [1000 + x0, 1000 + x1, PAD_Y, PAD_Y + high, Z + z0, Z + z1, 7])]), low = [1000, PAD_Y + 2, 4000], asks = []
  core.living_figure(...low, ...BODY)
  const id = core.living_last(), motor = numbers(ON_FOOT)
  new Float32Array(core.memory.buffer, core.edits_room(motor.length), motor.length).set(motor)
  core.living_motor(id, motor.length)
  const pose = { x: 100.1, y: low[1] / 10 + 1.65, z: Z / 10, yaw: Math.PI / 2, pitch: -0.1 }
  let going = false
  const me = person({ send: (a) => asks.push(a), wake() {}, own: true, kind: (x, y, z) => core.world_kind(x, y, z), input: { held: (k) => going && keys.includes(k), turn: () => [0, 0], stick: [0, 0], push: () => () => {} }, hud: { panel: stub, cue: () => ({ remove() {} }), card() {}, notice() {} }, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.footPushOut = boxes([...things, ...cars].map(([x, z, hw, hd]) => [1001 + x, Z + z, hw, hd]))
  const all = [...cars, ...lives], rows = all.map(([, , hw, hd]) => Float32Array.from({ length: 14 * 4 }, (_, i) => [-hw, hw, -hd, hd][i % 4]))
  me.decks = (_x, _z, _reach, out) => { all.forEach(([x, z], i) => { out[i] = { of: all[i], at: [1001 + x, PAD_Y, Z + z], rot: [0, 0, 0, 1], vel: [0, 0, 0], turning: 0, rows: rows[i], lives: i >= cars.length } }); return all.length }
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id, com: BODY.map((v) => v / 2) })
  me.heard({ figure: id, bodies: 1 }, made)
  const words = (at, n) => new Uint32Array(core.memory.buffer, at, n).slice(), path = []
  for (let t = -0.5; t < seconds; t += dt) {
    going = t >= 0
    me.frame(dt)
    for (const a of asks.splice(0)) {
      if (a.kick) core.living_kick(id, ...a.kick.speed)
      if (a.cars) { if (a.cars.length) new Float32Array(core.memory.buffer, core.edits_room(a.cars.length), a.cars.length).set(a.cars); core.bodies_drawn_cars(a.cars.length) }
      if (a.walk) core.living_walk(id, a.walk.heading, a.walk.go, a.walk.side, a.walk.rise, a.walk.jump ? 1 : 0)
    }
    const said = read(words(core.bodies_words(), core.bodies_advance(dt))), drawn = core.bodies_draw_moves()
    me.heard({ step: true, steps: core.bodies_last_steps(), simDt: core.bodies_last_pose_dt(), poseHorizon: 0.1, bodies: 1, drawMoves: words(drawn, 2 + words(drawn, 2)[1]) }, said)
    const move = said.moves.find((m) => m.id === id)
    if (move && going) path.push({ t, x: move.pos[0] - 1001, y: move.pos[1] - PAD_Y, z: move.pos[2] - Z })
  }
  return path
}
const when = (path, x) => path.find((p) => p.x > x)?.t ?? Infinity
/** How deep the middle of the body comes into a box at the worst (cells): 0 where it stays out. */
const inside = (path, [cx, cz, hw, hd]) => Math.max(0, ...path.map((p) => Math.min(hw - Math.abs(p.x - cx), hd - Math.abs(p.z - cz))))
const JOG = ['KeyW'], SPRINT = ['KeyW', 'ShiftLeft']

const free = new Map([[JOG, when(runs({ keys: JOG }), 80)], [SPRINT, when(runs({ keys: SPRINT }), 80)]])
for (const [name, o] of Object.entries({
  'a planter': { things: [[AHEAD, 0, 4, 4]] }, 'a planter met off its middle': { things: [[AHEAD, 2, 4, 4]] }, 'a bench across the way': { things: [[AHEAD, 1, 3, 8]] },
  'a post': { wall: [[59, 62, -1, 2]] }, 'a hydrant': { wall: [[58, 62, -2, 2, 8]] }, 'a crate half a metre high': { wall: [[56, 64, -4, 4, 5]] },
})) for (const keys of [JOG, SPRINT]) for (const dt of [1 / 60, 1 / 20]) {
  const p = runs({ ...o, keys, dt }), late = when(p, 80) - free.get(keys), deep = Math.max(0, ...(o.things ?? []).map((b) => inside(p, b))), last = p.at(-1), turned = Math.abs(last.z - p.findLast((q) => q.x < last.x - 20).z)
  check(late < 0.4 && deep < 0.5 && turned < 1, `${name}, at a ${keys === JOG ? 'jog' : 'sprint'}, ${Math.round(1 / dt)} fps: gone round ${late.toFixed(2)} s later than an empty road, ${deep.toFixed(1)} cells into it, then straight on`)
}
for (const [name, o, far] of [['a wall', { wall: [[60, 63, -60, 60]] }, 60], ['the flank of a car', { things: [[70, 0, 10, 24]] }, 60]]) for (const keys of [JOG, SPRINT]) {
  const p = runs({ ...o, keys }), x = Math.max(...p.map((q) => q.x)), aside = Math.max(...p.map((q) => Math.abs(q.z)))
  check(x < far && aside < 2, `${name}, at a ${keys === JOG ? 'jog' : 'sprint'}: stops them ${(far - x).toFixed(1)} cells off, ${aside.toFixed(1)} cells aside`)
}
// (A car that comes to them stops, and waits for as long as they stand at its bonnet: 4 to 13 s in two of three runs down Clay St.)
for (const [name, z] of [['the front of a car', 0], ['the front of a car, off its middle', 5]]) for (const keys of [JOG, SPRINT]) for (const dt of [1 / 60, 1 / 20]) {
  const car = [82, z, 22, 9], p = runs({ cars: [car], keys, dt, seconds: 5 }), late = when(p, 112) - 112 / 80 * free.get(keys), deep = inside(p, car)
  check(late < 1.2 && deep < 0.5, `${name}, at a ${keys === JOG ? 'jog' : 'sprint'}, ${Math.round(1 / dt)} fps: held, then past it ${late.toFixed(2)} s later than an empty road, ${deep.toFixed(1)} cells into it`)
}
// (One that was struck or shot at lives in the core and puts nobody aside here: they stood 12 s at the front of one.)
for (const z of [0, 5, -9]) for (const keys of [JOG, SPRINT]) for (const dt of [1 / 60, 1 / 20]) {
  const car = [82, z, 22, 9], p = runs({ lives: [car], keys, dt, seconds: 5 }), late = when(p, 112) - 112 / 80 * free.get(keys), deep = inside(p, car)
  check(late < 1.2 && deep < 0.5, `the front of a car that lives, ${Math.abs(z)} cells off its middle, at a ${keys === JOG ? 'jog' : 'sprint'}, ${Math.round(1 / dt)} fps: held, then past it ${late.toFixed(2)} s later than an empty road, ${deep.toFixed(1)} cells into it`)
}
{
  const p = runs({ cars: [[70, 0, 9, 24]], keys: SPRINT }), x = Math.max(...p.map((q) => q.x)), aside = Math.max(...p.map((q) => Math.abs(q.z)))
  check(x < 61 && aside < 2, `the middle of a car's flank stops them ${(61 - x).toFixed(1)} cells off, ${aside.toFixed(1)} cells aside`)
}
const stoop = Array.from({ length: 8 }, (_, i) => [50 + i * 3, 110, -7, 7, 2 + i * 2]), up = runs({ wall: stoop, seconds: 4 }), high = Math.max(...up.map((q) => q.y)) - up[0].y
check(high > 14 && Math.abs(up.at(-1).z) < 2, `a stoop as wide as a door: run up ${high.toFixed(1)} cells of its 16, ${Math.abs(up.at(-1).z).toFixed(1)} cells aside`)

if (failures.length) { console.error(`\nrun-round: ${failures.length} failed`); process.exit(1) }
console.log('run-round: ok')
