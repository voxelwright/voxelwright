// Getting on, riding and getting off what is driven (#333), in Node, the page's living.ts and wheels.ts with the GPU
// and the solver stood in for: a scooter and a moped keep their whole look and their own wheels; the ridden car and
// the nearest keep their 3D wheels when there are more than 64 to draw; the rider sits on the seat where the body's
// middle of mass is; getting off puts the person on the road beside it, clear of a wall; a landing is heard however
// the wheels come down; and what the wheels roll on is read as the core reads it.
//
//   node test/riding.mjs
import { buildDeliveryVehicle, defaultUpgrades } from '../page/delivery-vehicles.ts'
import * as live from '../page/living.ts'
import * as wheels from '../page/wheels.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const M = 10

// The page's document and media queries, as little of them as living() touches.
const element = () => {
  const el = {
    hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {},
    querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element),
  }
  return el
}
globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720

const told = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] }
const said = (spawned) => ({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned })
const filled = (kinds) => { let n = 0; for (const k of kinds) if (k) n++; return n }

/** A living() on a flat road at `road` metres, with `walls` (cells) standing; the looks it is asked for are kept. */
const harness = ({ road = 15.6, walls = () => false } = {}) => {
  const pieces = new Map(), looks = []
  const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
  const alive = live.living({
    body: () => null,
    kind: (x, y, z) => (walls(x, y, z) ? 6 : y < road * M ? 6 : 0),
    send: () => {}, wake: () => {},
    piece: (id) => pieces.get(id),
    look: (kinds, size) => { looks.push(kinds); return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} } },
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
    pose,
    ground: () => road,
  })
  let next = 1
  /** Brings `making` to life with its body's middle of mass at `com` (cells from its low corner), standing at `at` (cells). */
  const spawn = async (making, com, at) => {
    const id = next++, done = alive.spawn(making)
    pieces.set(id, { pos: [...at], rot: [0, 0, 0, 1], cell: 1, born: { id, cells: 1, low: [...making.low], size: [...making.size], com: [...com], faces: new Uint32Array(0) }, destroy() {} })
    alive.heard(said(id), told)
    const thing = await done
    await new Promise((r) => setTimeout(r, 20))
    return thing
  }
  return { alive, pieces, looks, pose, spawn }
}

const road = 15.6, x0 = 760, z0 = 4074, low = (y = road * M) => [x0, y, z0]

// 1. Two-wheelers: their whole sculpted look, and no car wheels drawn on them; a four-wheeled car still is carved.
console.log('1. the scooter and the moped keep their look and their own wheels')
for (const id of ['scooter', 'moped', 'prius']) {
  const h = harness()
  const making = { ...buildDeliveryVehicle(id, defaultUpgrades()), low: low() }
  await h.spawn(making, making.size.map((s) => s / 2), [x0 + 10, road * M + 6, z0 + 5])
  const kept = h.looks.length ? filled(h.looks[0]) : -1, had = filled(making.fine[0].cells)
  const car = typeof wheels.rollsOnCarWheels === 'function' && wheels.rollsOnCarWheels(making.motor, making.controls)
  if (id === 'prius') check(car && kept > 0 && kept < had, `the Prius is drawn with 3D wheels in carved wells (${had} -> ${kept} cells)`)
  else check(!car && kept === had, `the ${id} keeps all ${had} cells of its look (drawn: ${kept}) and gets no car wheels (${car})`)
}

// 2. More than 64 wheels: the ridden car and the nearest get theirs, each car all four or none.
console.log('2. the 64-wheel budget goes to the ridden car first, then the nearest')
{
  const cars = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, pos: [i * 100, 0, 0], feet: [1, 2, 3, 4] }))
  cars.push({ id: 99, pos: [5000, 0, 0], feet: [1, 2, 3, 4], ridden: true })   // made last and far off: the player's own
  const chosen = typeof wheels.wheelsFirst === 'function' ? wheels.wheelsFirst(cars, [1900, 0, 0]) : cars.slice(0, 16)
  const ids = new Set(chosen.map((v) => v.id)), wheelsDrawn = chosen.reduce((n, v) => n + v.feet.length, 0)
  check(ids.has(99), 'the ridden car, made last, has its wheels')
  check(ids.has(20) && ids.has(19) && !ids.has(1), `the nearest the eye have theirs and the farthest go without (${[...ids].sort((a, b) => a - b).join(' ')})`)
  check(wheelsDrawn <= 64 && chosen.every((v) => v.feet.length === 4), `no more than 64 wheels, whole cars only (${wheelsDrawn})`)
}

// 3 and 4. The rider sits where the seat is with the body's middle of mass where the core put it; getting off.
console.log('3, 4. on the seat, and off beside it')
for (const id of ['scooter', 'moped']) {
  const h = harness()
  const making = { ...buildDeliveryVehicle(id, defaultUpgrades()), low: low() }
  // The core's middle of mass is low and forward of the box's middle (the judge measured -22 cm and +13.6 cm on the scooter).
  const com = [making.size[0] / 2 + 1.4, making.size[1] / 2 - 2.2, making.size[2] / 2 - 0.2]
  const at = [x0 + com[0], road * M + com[1] + 0.5, z0 + com[2]]
  const thing = await h.spawn(making, com, at)
  h.alive.mount(thing)
  const r = h.alive.rider, seat = making.seats[0], want = [at[0] + seat[0] - com[0], at[1] + seat[1] - com[1], at[2] + seat[2] - com[2]]
  const off = r ? Math.hypot(r.at[0] - want[0], r.at[1] - want[1], r.at[2] - want[2]) : Infinity
  check(off < 0.05, `the ${id}'s rider is on its seat (${(off * M).toFixed(1)} cm off)`)
  // The driving camera had the eye high up (Cinema's helicopter shot); off, the person stands on the road.
  h.pose.y = road + 10.5
  h.alive.mount(null)
  check(Math.abs(h.pose.y - (road + 1.7)) < 0.05, `getting off the ${id} the eye is a person's height over the road (${(h.pose.y - road).toFixed(2)} m), not where the camera was`)
}
{
  // A car whose front is along z (front 2): it is set down past half its width, and on the side away from a wall.
  const h = harness({ walls: (x) => x >= x0 - 25 && x < x0 - 5 })
  const making = { ...buildDeliveryVehicle('prius', defaultUpgrades()), low: low() }
  const motor = { ...making.motor, front: 2, feet: making.motor.feet.map((f) => ({ ...f, at: [f.at[2], f.at[1], f.at[0]] })) }
  const size = [making.size[2], making.size[1], making.size[0]]
  const turned = { ...making, motor, size, fine: undefined, cells: new Int32Array(size[0] * size[1] * size[2]) }
  const com = size.map((s) => s / 2), at = [x0 + com[0], road * M + com[1], z0 + com[2]]
  const thing = await h.spawn(turned, com, at)
  h.alive.mount(thing)
  h.alive.mount(null)
  const across = Math.abs(h.pose.x - at[0] / M)
  check(Math.abs(across - (size[0] / M / 2 + 1.2)) < 0.05 && h.pose.x > at[0] / M, `off a car facing along z: ${across.toFixed(2)} m across from its middle, half its width and a step (${(size[0] / M / 2 + 1.2).toFixed(2)}), on the side away from the wall beside its right`)
}

// 5. A landing is a landing however the wheels come down (the judge's tilted 60 Hz landing: 0, 1, 2, 2, 2, 3, 4).
console.log('5. landings')
{
  const air = { up: false, fall: 0 }, wheelsDown = [4, 0, 0, 1, 2, 2, 2, 3, 4], up = [0, -30, -60, -40, -12, -4, 0, 0, 0]
  const heard = typeof live.landed === 'function' ? wheelsDown.map((n, i) => live.landed(air, n, up[i])) : []
  check(heard.filter((f) => f < -20).length === 1 && heard[4] === -60, `the tilted landing is heard once, as it lands on two wheels, with its fastest fall (${heard.join(', ')})`)
}

// 6. What the wheels roll on, as the core reads it.
console.log('6. the road under the wheels')
{
  const on = (top, elevated, rain) => (typeof live.rollingOn === 'function' ? live.rollingOn(top, elevated, rain).surface : 'missing')
  check(on(3, true, 0) === 'paved', `a bridge over a park is paved (${on(3, true, 0)})`)
  check(on(3, false, 0) === 'offroad', `grass is off the road (${on(3, false, 0)})`)
  check(on(5, false, 0) === 'wet', `shallow water is wet (${on(5, false, 0)})`)
  check(on(6, false, 0.1) === 'wet', `light rain wets the road, as it cuts grip in the core (${on(6, false, 0.1)})`)
  check(on(6, false, 0) === 'paved', `dry asphalt is paved (${on(6, false, 0)})`)
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('riding: ok')
