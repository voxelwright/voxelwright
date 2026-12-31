// The first rocket at a street car nobody has touched (#2590). A street car has no body until something wakes it, so the blast
// was over before there was a car to hurt: it was thrown down the street whole, and only a second rocket broke it. The street's
// own waking, the real car keeper and the real `engine/page/core.wasm`: the car is to break as one breaks that lived already.
//
//   node kits/test/rocket-first-hit.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const element = () => ({
  hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
  style: { setProperty() {}, removeProperty() {} },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  append() {}, replaceChildren() {}, remove() {}, checkVisibility: () => true, setAttribute() {}, addEventListener() {}, removeEventListener() {},
  querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element), firstChild: { data: '' },
})
globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720

const { living } = await import('../vehicles/living/controller.ts')
const { createToldScratch, readInto } = await import('../../engine/page/told.ts')
const { tellMass } = await import('../../engine/page/living/motor.ts')
const { useFineCore } = await import('../../engine/page/fine-core.ts')
const { createTrafficReactive } = await import('../open-world/street/traffic-reactive.ts')
const { createTrafficShared } = await import('../open-world/street/traffic-state.ts')
const { createTrafficSpawn } = await import('../open-world/street/traffic-spawn.ts')
const { BLAST_OVER, createTrafficWake } = await import('../open-world/street/traffic-wake.ts')
const { DEFAULT_STREET_PLACE_CONFIG } = await import('../open-world/street/types.ts')
const { VehicleTable } = await import('../open-world/street/vehicles.ts')

const page = (path) => readFile(new URL('../../engine/page/' + path, import.meta.url))
const wasm = await WebAssembly.compile(await page('core.wasm'))
const spec = JSON.parse(await page('valet/steiner.json'))
const model = { ...spec, id: 'steiner', front: spec.motor.front, long: spec.size[0], wide: spec.size[2] }
const ROAD = 2400, ROCK = 2, X = 500, Z = 400, H = 1 / 60, RADIUS = 14
const ok = (msg) => console.log(`  ok   ${msg}`)

/**
 * A blast beside a car on a flat road, and what became of the car a second and a half later.
 * `awake`: it had its body before. `making`: seconds its body takes to make. `after`: the blast reaches the core only when the
 * car is there (the page hears of its own rocket first). `away`: cells from the car's middle to the blast.
 */
async function rocket({ awake = false, making = 0, after = false, away = 16 }) {
  const { exports: core } = await WebAssembly.instantiate(wasm, {})
  useFineCore(core)
  // Ask for the room first, since that may grow the memory.
  const put = (values, Type = Int32Array) => { const room = core.edits_room(values.length); new Type(core.memory.buffer, room, values.length).set(values) }
  // Extend the rock below the blast's support scan. A floating 40-cell slab
  // broke away under the car even when the crater missed all four wheels.
  put([5, 1, 0, 1000, ROAD - 140, ROAD, 100, 700, ROCK]); core.world_edit(-1)
  const moving = new Map(), scratch = createToldScratch(), broke = [], orders = [], due = []
  let now = 0, body = 0
  const piece = (b) => ({ born: { ...b, com: [...b.com], low: [...b.low], size: [...b.size] }, pos: b.low.map((v, a) => v + b.com[a]), rot: [0, 0, 0, 1], cell: 1, destroy() {} })
  const hear = (n, extra = {}) => {
    const at = core.bodies_words(), words = new Uint32Array(core.memory.buffer, at, n).slice(), told = readInto(words, scratch)
    alive.heard({ age: 0, words, bodies: core.bodies_count(), tried: 0, released: false, burning: 0, flowing: false, ms: 0, ...extra }, told)
    for (const b of told.born) moving.set(b.id, piece(b))
    for (const id of told.broke) { broke.push(id); moving.delete(id) }
    for (const m of told.moves) { const p = moving.get(m.id); if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] } }
    for (const g of told.gone) moving.delete(g.id)
  }
  // As the mover does it, order by order (engine/page/mover.ts).
  const send = (ask) => {
    if (ask.spawn) {
      const s = ask.spawn
      due.push([now + making, () => {
        // The late car measures an expired impulse. A falling road would move it too.
        if (making > BLAST_OVER) {
          for (const { at: [x, , z] } of model.motor.feet) {
            const wx = Math.floor(X - model.long / 2 + x), wz = Math.floor(Z - model.wide / 2 + z)
            assert.equal(core.world_kind(wx, ROAD - 1, wz), ROCK, `intact road under the late car at ${wx}, ${wz}`)
          }
        }
        put(s.cells)
        const n = core.living_spawn(...s.size, ...s.low, s.take ? 1 : 0), id = core.living_last()
        body = id
        hear(n, { spawned: id })
        put(s.motor, Float32Array); core.living_motor(id, s.motor.length)
        if (s.mass) tellMass(core, id, s.mass)
      }])
    }
    if (ask.place) core.living_place(ask.place.id, ...ask.place.at, ...ask.place.rot)
    if (ask.kick) { orders.push('kick'); core.living_kick(ask.kick.id, ...ask.kick.speed) }
    if (ask.blasted) { orders.push('blasted'); core.living_blast(ask.blasted.id, ...ask.blasted.at, ask.blasted.radius) }
    if (ask.vanish !== undefined) hear(core.living_vanish(ask.vanish))
  }
  const alive = living({
    send, wake() {}, piece: (id) => moving.get(id),
    look: (kinds, size) => piece({ id: 0, cells: 0, size: [...size], com: [0, 0, 0], low: [0, 0, 0], faces: new Uint32Array(0) }),
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, key: element, cue: () => ({ remove() {} }), card() {}, notice() {}, badge() {} },
    pose: { x: X / 10, y: ROAD / 10 + 2, z: Z / 10 + 40, yaw: 0, pitch: 0 }, ground: () => ROAD / 10, solid: () => false,
    fx: new Proxy({}, { get: (_t, k) => (k === 'day' ? () => 1 : () => {}) }),
  })
  const shocks = [], vehicles = new VehicleTable()
  const tc = createTrafficShared({ alive, input: { held: () => false }, shocks, clock: () => 1000 + now }, DEFAULT_STREET_PLACE_CONFIG, vehicles, { markSlotTaken() {} },
    { wakesCoarseHero: () => true, isHuskModel: () => false, wakeParts: () => [], ownWheelsOf: () => undefined, hide() {}, show() {} }, { getSimTime: () => now })
  Object.assign(tc, createTrafficSpawn(tc), createTrafficWake(tc), createTrafficReactive(tc))
  const c = vehicles.alloc({ id: 1, model, x: X, y: ROAD, z: Z, heading: 0, v: 0, paint: -1, kind: 'traffic', lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false } })
  tc.traffic.push(c)
  const frame = async () => {
    for (let i = due.length - 1; i >= 0; i--) if (due[i][0] <= now) due.splice(i, 1)[0][1]()
    await new Promise(setImmediate)
    hear(core.bodies_advance(H)); alive.frame(H); now += H
    tc.shaken({})
    for (const [car, how] of tc.pending) void tc.wake(car, how)
    await new Promise(setImmediate)
  }
  if (awake) { tc.pending.set(c, { inside: false }); for (let i = 0; i < 60; i++) await frame() }

  const at = [X - 4, ROAD + 5, Z - away], blast = () => hear(core.bodies_blast(...at, RADIUS, -1, 0))
  shocks.push({ at, radius: RADIUS, t: 1000 + now })
  if (!after) blast()
  let gone = !after, first = null, still = null, moved = 0
  for (let i = 0; i < Math.round((1.5 + making) / H); i++) {
    await frame()
    const p = moving.get(body)
    if (!gone && orders.length) { gone = true; blast() }
    // (Its body is made high over the street, and put where the car stands.)
    if (p && p.pos[1] < ROAD + 500) { still ??= [...p.pos]; moved = Math.max(moved, Math.hypot(...p.pos.map((v, a) => v - still[a]))) }
    if (broke.includes(body)) first ??= i * H
  }
  return { woke: body > 0, broke: broke.filter((b) => b === body).length, first, moved, hulk: alive.chunks().filter((q) => q.cutKind === 4).length, orders }
}

const lived = await rocket({ awake: true })
assert.ok(lived.broke === 1 && lived.hulk === 1, `a car that lives is broken by it (${JSON.stringify(lived)})`)
ok(`a car that had its body already is a wreck ${lived.first.toFixed(2)} s after the blast`)

const untouched = await rocket({})
assert.ok(untouched.woke, 'the blast wakes the street car')
assert.ok(untouched.broke === 1 && untouched.hulk === 1, `the first rocket at a car nobody has touched must break it as it breaks that one (${JSON.stringify(untouched)})`)
assert.ok(untouched.first < 0.3, `and at once (${untouched.first} s)`)
ok(`so is a street car nobody had touched, ${untouched.first.toFixed(2)} s after it`)

const slow = await rocket({ making: 0.5 })
assert.ok(slow.broke === 1 && slow.hulk === 1, `a body half a second in the making is told of it too (${JSON.stringify(slow)})`)
ok('and one whose body took half a second to make')

const early = await rocket({ after: true })
assert.ok(early.broke === 1 && early.hulk === 1 && early.orders.filter((o) => o === 'blasted').length === 1, `told of it before it goes off, it breaks once (${JSON.stringify(early)})`)
ok('and one that was there before the blast itself reached the solver, once')

// (A little further off, so that its crater is not under the wheels.)
const [beside, late] = [await rocket({ away: 26 }), await rocket({ away: 26, making: BLAST_OVER + 1 })]
assert.ok(beside.broke === 1 || beside.moved > 20, `this blast does reach the car (${JSON.stringify(beside)})`)
assert.ok(late.woke && late.broke === 0 && late.orders.length === 0 && late.moved < 5, `a car that comes ${BLAST_OVER + 1} s later is not struck by a blast that is over (${JSON.stringify(late)})`)
ok(`a car whose body comes ${BLAST_OVER + 1} s later stands unhurt where it stood`)

const far = await rocket({ away: 75 })
assert.ok(!far.woke && far.broke === 0, `a blast 7.5 m off moves no car, and wakes none (${JSON.stringify(far)})`)
ok('a car out of its reach is let be')
console.log('rocket-first-hit: all passed')
