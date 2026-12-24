// Getting on, riding and getting off what is driven (#333), in Node, the page's living.ts and wheels.ts with the GPU
// and the solver stood in for: a scooter and a moped keep their whole look and their own wheels; the ridden car and
// the nearest keep their 3D wheels when there are more than 64 to draw; the rider sits on the seat where the body's
// middle of mass is; getting off puts the person on the road beside it, clear of a wall; a landing is heard however
// the wheels come down; and what the wheels roll on is read as the core reads it.
//
//   node ../kits/test/riding.mjs
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDeliveryScooter, defaultUpgrades } from '../../engine/page/delivery-vehicles.ts'
import { hasEntered } from '../../engine/page/hud-enter.ts'
import { link } from '../../engine/page/link.ts'
import * as live from '../../engine/page/living.ts'
import { living } from '../vehicles/living/controller.ts'
import * as wheels from '../../engine/page/wheels.ts'
import { serve } from '../../engine/test/kit.mjs'

/** `making` with a 2.5 cm look of its own cells. The preset car has had none since its sculpted one was retired (#2239);
 * a made thing may still wear one, and the carving, the crash and the repair below are those of a car that does. */
function withFine(making) {
  const [w, h, d] = making.size, per = 4, size = [w * per, h * per, d * per], cells = new Uint16Array(size[0] * size[1] * size[2])
  for (let y = 0; y < size[1]; y++) for (let z = 0; z < size[2]; z++) for (let x = 0; x < size[0]; x++) {
    cells[x + size[0] * (z + size[2] * y)] = making.cells[Math.floor(x / per) + w * (Math.floor(z / per) + d * Math.floor(y / per))]
  }
  return { ...making, fine: [{ size, per, low: [0, 0, 0], cells }] }
}

/** A 4-wheel AWD test car with rear axle at x=9.2 and front axle at x=35.0 (built from living.ts `car`). */
function makeAwdCar(low) {
  const base = withFine(live.car(low))
  const [, , bd] = base.size
  const foot = (x, z, front) => ({ at: [x, 3.1, z], reach: 5.8, steers: front, drives: true })
  return {
    ...base,
    motor: {
      ...base.motor,
      feet: [foot(9.2, 1, false), foot(9.2, bd - 1, false), foot(35.0, 1, true), foot(35.0, bd - 1, true)],
    },
  }
}

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const M = 10

// The page's document and media queries, as little of them as living() touches.
const element = () => {
  const el = {
    hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '',
    style: { setProperty() {}, removeProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    append() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, checkVisibility: () => true,
    querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element), firstChild: { data: '' },
  }
  return el
}
globalThis.document = { documentElement: element(), head: element(), body: element(), createElement: element, getElementById: () => null, querySelector: () => null, addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.innerWidth = 1280
globalThis.innerHeight = 720

const told = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] }
const said = (spawned) => ({ age: 0, words: new Int32Array(0), bodies: 1, burning: 0, flowing: false, released: false, ms: 0, tried: 0, spawned })
const filled = (kinds) => { let n = 0; for (const k of kinds) if (k) n++; return n }

/** A living() on a flat road at `road` metres, with `walls` (cells) standing; the looks it is asked for are kept. */
const harness = ({ road = 15.6, walls = () => false, world = null, body = () => null } = {}) => {
  const pieces = new Map(), reports = new Map(), looks = [], notices = [], sent = [], modes = []
  const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
  const opts = {
    body,
    kind: (x, y, z) => (walls(x, y, z) ? 6 : y < road * M ? 6 : 0),
    send: (ask) => sent.push(ask), wake: () => {},
    piece: (id) => pieces.get(id),
    reported: piece => reports.get(piece),
    look: (kinds, size) => { looks.push(kinds); return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} } },
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: (mode) => { modes.push(mode); return () => {} }, live: () => true, top: 'moving', locked: false, movementBlocked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice(text) { notices.push(text) } },
    pose,
    ground: () => road,
  }
  // (A world that is there only once `world.on`: a thing is spawned as one alone, then got on in a shared world.)
  if (world) Object.defineProperty(opts, 'world', { get: () => (world.on ? world : null) })
  const alive = living(opts)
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
  return { alive, pieces, reports, looks, notices, pose, spawn, sent, modes, input: opts.input }
}

const road = 15.6, x0 = 760, z0 = 4074, low = (y = road * M) => [x0, y, z0]

// 1. Two-wheelers: their whole sculpted look, and no car wheels drawn on them; a four-wheeled car still is carved.
console.log('1. the scooter keeps its look and its own wheels; a four-wheel car is carved')
for (const id of ['scooter', 'car']) {
  const h = harness()
  const making = id === 'car' ? makeAwdCar(low()) : { ...buildDeliveryScooter(defaultUpgrades()), low: low() }
  await h.spawn(making, making.size.map((s) => s / 2), [x0 + 10, road * M + 6, z0 + 5])
  const kept = h.looks.length ? filled(h.looks[0]) : -1, had = filled(making.fine[0].cells)
  const car = typeof wheels.rollsOnCarWheels === 'function' && wheels.rollsOnCarWheels(making.motor, making.controls)
  if (id === 'car') check(car && kept > 0 && kept < had, `the four-wheel car is drawn with 3D wheels in carved wells (${had} -> ${kept} cells)`)
  else check(!car && kept === had, `the ${id} keeps all ${had} cells of its look (drawn: ${kept}) and gets no car wheels (${car})`)
}

// 1b. The car somebody got out of as it went is theirs until it has come to rest, and nobody's once something else moves it (#1405).
console.log('1b. a car left rolling')
{
  const at = [x0 + 20, road * M + 6, z0 + 9]
  const drive = async () => {
    const h = harness(), car = await h.spawn(makeAwdCar(low()), [21, 8, 9], at)
    /** Rolls at `speed` for `seconds`, as the solver tells it: asleep (null), it is not told at all. */
    const rolls = (speed, seconds) => {
      for (let t = 0; t < seconds; t += 1 / 20) {
        h.alive.heard({ ...said([]), spawned: undefined, step: true, steps: 6 }, { ...told, live: speed === null ? [] : [{ id: car.id, speed, horizontalSpeed: Math.abs(speed), feet: 4, touches: 0, go: 0, turn: 0, rise: 0, aloft: false, boosting: false, launching: false, needsRepair: false, wrecked: false, boost: 1, burnout: 0, detachedWheels: 0, wear: 0, frame: [0, 0, 0, 1] }] })
        h.alive.frame(1 / 20)
      }
    }
    h.alive.mount(car)
    check(h.alive.left === null, 'nobody has left it while it is driven')
    rolls(200, 0.2)
    h.alive.mount(null)
    check(h.alive.left === car, 'got out of, it is the car they left')
    return { ...h, car, rolls }
  }
  const a = await drive()
  a.rolls(150, 0.5); a.rolls(0.5, 0.6)
  check(a.alive.left === a.car, 'slowed for a moment with nobody about, it is still theirs')
  a.rolls(60, 0.5); a.rolls(-40, 1.5)
  check(a.alive.left === a.car, 'and rolling on downhill, or backwards')
  a.rolls(0, 1.5)
  check(a.alive.left === null, 'stood still for a second, it is not')
  a.rolls(90, 0.5)
  check(a.alive.left === null, 'whatever moves it after that')
  const slow = await drive()
  slow.rolls(0.5, 0.2)
  for (let f = 0; f < 90; f++) slow.alive.frame(1 / 60)
  check(slow.alive.left === slow.car, 'a busy solver says nothing for a second and a half: how it stood before that is no news')
  slow.rolls(70, 0.2)
  check(slow.alive.left === slow.car, 'and it was rolling downhill')
  slow.rolls(null, 0.05)
  check(slow.alive.left === null, 'the solver put it to sleep: it has come to rest')
  const reset = await drive()
  reset.alive.mount(reset.car)
  reset.alive.forget()
  check(reset.alive.left === null && reset.alive.riding === null, 'in a world that was reset while they drove it, nobody left it')
  for (const [what, does] of [
    ['placed by the game', (h) => h.alive.place(h.car, at, [0, 0, 0, 1])],
    ['taken by a pilot', (h) => h.alive.pilot(h.car, null, 0, 90)],
    ['gone', (h) => h.alive.vanish(h.car)],
    ['in a world that was reset', (h) => h.alive.forget()],
    ['left for another', async (h) => h.alive.mount(await h.spawn(makeAwdCar(low()), [21, 8, 9], at))],
  ]) {
    const h = await drive()
    await does(h)
    check(h.alive.left === null, `${what}, it is nobody's`)
  }
}

// 2. More than 64 wheels: the ridden car and the nearest get theirs, each car all four or none.
console.log('2. the 64-wheel budget goes to the ridden car first, then the nearest')
{
  const cars = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, pos: [i * 100, 0, 0], feet: [1, 2, 3, 4] }))
  cars.push({ id: 99, pos: [5000, 0, 0], feet: [1, 2, 3, 4], ridden: true })   // made last and far off: the player's own
  const chosen = typeof wheels.wheelsFirst === 'function' ? wheels.wheelsFirst(cars, [1900, 0, 0], 64) : cars.slice(0, 16)
  const ids = new Set(chosen.map((v) => v.id)), wheelsDrawn = chosen.reduce((n, v) => n + v.feet.length, 0)
  check(ids.has(99), 'the ridden car, made last, has its wheels')
  check(ids.has(20) && ids.has(19) && !ids.has(1), `the nearest the eye have theirs and the farthest go without (${[...ids].sort((a, b) => a - b).join(' ')})`)
  check(wheelsDrawn <= 64 && chosen.every((v) => v.feet.length === 4), `no more than 64 wheels, whole cars only (${wheelsDrawn})`)
}

// 3 and 4. The rider sits where the seat is with the body's middle of mass where the core put it; getting off.
console.log('3, 4. on the seat, and off beside it')
{
  const id = 'scooter'
  const h = harness()
  const making = { ...buildDeliveryScooter(defaultUpgrades()), low: low() }
  // The core's middle of mass is low and forward of the box's middle (the judge measured -22 cm and +13.6 cm on the scooter).
  const com = [making.size[0] / 2 + 1.4, making.size[1] / 2 - 2.2, making.size[2] / 2 - 0.2]
  const at = [x0 + com[0], road * M + com[1] + 0.5, z0 + com[2]]
  const thing = await h.spawn(making, com, at)
  h.alive.mount(thing)
  const piece = h.pieces.get(thing.id)
  const repaired = { step: -1, toPos: [at[0] + 2, at[1], at[2]], toRot: piece.rot }
  h.reports.set(piece, repaired)
  check(h.alive.where(thing, 'solver')?.at === repaired.toPos, 'a repair reports a solver pose even without a tick')
  h.alive.place(thing, at, piece.rot)
  check(!h.alive.where(thing, 'solver'), 'a late repair pose cannot undo a newer placement')
  h.reports.delete(piece)
  check(!h.alive.where(thing, 'solver'), 'a placed body cannot borrow its optimistic drawing pose')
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
  const making = makeAwdCar(low())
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

// 7. Drawn wheel steering uses the physics core's reported steer_rad without re-deriving or clipping at 0.58 (#333 item 6).
console.log('7. core-reported wheel steering angle')
{
  Object.assign(globalThis, {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    GPUBufferUsage: { VERTEX: 1, COPY_DST: 2, UNIFORM: 4 },
  })
  const noop = () => ({})
  let lighting
  const renderer = await wheels.wheels({
    createShaderModule: () => ({ getCompilationInfo: () => ({ messages: [] }) }),
    createBindGroupLayout: noop, createPipelineLayout: noop, createRenderPipelineAsync: async () => ({}),
    createBuffer: ({ usage }) => ({ usage }), createBindGroup: noop,
    queue: { writeBuffer(buffer, _offset, data) {
      if (buffer.usage & GPUBufferUsage.UNIFORM) lighting = { day: data[11], sunDay: data[19] }
    } },
  }, 'rgba8unorm', {})
  const h = harness()
  const making = makeAwdCar(low())
  const thing = await h.spawn(making, making.size.map((s) => s / 2), [x0 + 22, road * M + 7, z0 + 9])
  // Simulate LIVE telemetry from core reporting steer_rad = 0.21 rad at top speed (vs steerInput = 1.0).
  h.alive.heard(said(0), {
    ...told,
    live: [{ id: thing.id, speed: 435, feet: 4, touches: 0, go: 1, turn: 1, rise: 0, aloft: false, boosting: false, launching: false, boost: 1, burnout: 0, detachedWheels: 0, frame: [0.21, 0, 0, 1] }],
  })
  const wv = {
    id: thing.id, pos: [x0 + 22, road * M + 7, z0 + 9], rot: [0, 0, 0, 1],
    size: making.size, low: making.low, bornLow: making.low, bornCom: making.size.map((s) => s / 2),
    front: making.motor.front, steerLimit: making.motor.steer, topSpeed: making.motor.top,
    feet: making.motor.feet, hasFine: false, steerInput: 1, fwdSpeed: 435, latSpeed: 40, drifting: true,
  }
  renderer.step(1 / 60, [wv], () => road * M)
  const gotPrius = renderer.state.get(thing.id)?.steer ?? NaN
  check(Math.abs(gotPrius - 0.21) < 1e-4, `Prius drawn wheels follow core steer_rad 0.21 directly (got ${gotPrius.toFixed(4)})`)

  const view = { eye: [wv.pos[0] - 100, wv.pos[1], wv.pos[2]], forward: [1, 0, 0], up: [0, 1, 0], right: [0, 0, 1], tanHalf: 1 }
  const sun = [1, 0.06, 0]
  renderer.light(sun, 0.5, 0)
  check(renderer.prepare({ size: [1280, 720] }, view) && lighting?.sunDay === 0 && lighting?.day === 0.5,
    `twilight keeps wheel ambient at 0.5 and removes direct sun (${JSON.stringify(lighting)})`)
  renderer.light(sun, 0.5, 0.25)
  check(renderer.prepare({ size: [1280, 720] }, view) && lighting?.sunDay === 0.125 && lighting?.day === 0.5,
    `wheel direct sun fades with day times direct (${JSON.stringify(lighting)})`)
  renderer.light(sun, 0.5)
  check(renderer.prepare({ size: [1280, 720] }, view) && lighting?.sunDay === 0.5 && lighting?.day === 0.5,
    `wheel direct sun defaults to the day factor (${JSON.stringify(lighting)})`)

  // Full 0.68 rad scooter-class steering angle is not clipped to 0.58 rad.
  renderer.step(1 / 60, [{ ...wv, id: 777, steerLimit: 0.68, steerRad: 0.68 }], () => road * M)
  const gotWide = renderer.state.get(777)?.steer ?? NaN
  check(Math.abs(gotWide - 0.68) < 1e-4, `wide 0.68 rad steering is not clipped to 0.58 (got ${gotWide.toFixed(4)})`)

  // 8. AWD burnout spins and smokes only rear (!steers) wheels while holding front (steers) wheels locked (#333 item 7).
  console.log('8. AWD burnout locks front wheels and spins/smokes only rears')
  renderer.clear()
  renderer.step(1 / 60, [{ ...wv, id: 888, fwdSpeed: 0, burnout: 0.9, pinned: true, steerRad: 0 }], () => road * M)
  const ws = renderer.state.get(888)?.wheels ?? []
  const rearRolls = ws.filter((_, i) => !making.motor.feet[i].steers).map((w) => w.roll)
  const frontRolls = ws.filter((_, i) => making.motor.feet[i].steers).map((w) => w.roll)
  check(
    rearRolls.length === 2 && rearRolls.every((r) => r > 0.3) && frontRolls.length === 2 && frontRolls.every((r) => r === 0),
    `AWD burnout spins rears (${rearRolls.map((r) => r.toFixed(2)).join(', ')}) and locks fronts (${frontRolls.map((r) => r.toFixed(2)).join(', ')})`,
  )
  // While the core pins them the front wheels stay still even sliding, with no burnout look (#349 review).
  renderer.clear()
  renderer.step(1 / 60, [{ ...wv, id: 890, fwdSpeed: 10, latSpeed: 40, throttle: 1, slip: 1, burnout: 0, pinned: true, steerRad: 0 }], () => road * M)
  const held = (renderer.state.get(890)?.wheels ?? []).filter((_, i) => making.motor.feet[i].steers).map((w) => w.roll)
  check(held.length === 2 && held.every((r) => r === 0), `pinned front wheels stay still in a slide (${held.map((r) => r.toFixed(3)).join(', ')})`)
  // The burnout look outlasts the core's own burnout (charge decay, rolling away): once the core lets the front wheels
  // go they roll with the road again (#349 review).
  renderer.clear()
  renderer.step(1 / 60, [{ ...wv, id: 889, fwdSpeed: 30, burnout: 0.9, pinned: false, steerRad: 0 }], () => road * M)
  const freed = (renderer.state.get(889)?.wheels ?? []).filter((_, i) => making.motor.feet[i].steers).map((w) => w.roll)
  check(freed.length === 2 && freed.every((r) => r > 0), `front wheels roll once the core ends its burnout (${freed.map((r) => r.toFixed(3)).join(', ')})`)

  // Told each wheel's own speed (#2017), it is drawn at that and nothing is guessed: one locked, one spinning, two rolling.
  renderer.clear()
  renderer.step(1 / 60, [{ ...wv, id: 891, fwdSpeed: 200, throttle: 1, slip: 1, burnout: 0.9, pinned: true, steerRad: 0, rims: [60, 60, 0, 120] }], () => road * M)
  const rims = (renderer.state.get(891)?.wheels ?? []).map((w) => w.roll)
  check(rims.length === 4 && rims[2] === 0 && rims[0] > 0 && Math.abs(rims[3] / rims[0] - 2) < 1e-3, `each wheel is drawn at its own rim's speed (${rims.map((r) => r.toFixed(3)).join(', ')})`)

  // Living.ts burnout smoke and skidmarks: while the core pins the fronts (W + Space at a standstill) only the rear
  // wheels smoke and mark; as a released burnout's charge fades (W alone) the still front wheels stay clean too.
  const fxWith = async (held, speed = 0, burnout = 0.9, rate = 1) => {
    const tracks = [], smokes = [], lifted = new Set()
    // How far the car has rolled since it was put down, so marks are read against where its wheels are now.
    let start = null
    const moved = () => { const p = pieces.get(1); return p && start !== null ? p.pos[0] - start : 0 }
    const pieces = new Map()
    const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
    const aliveFx = living({
      body: () => null,
      kind: (x, y, z) => (y < road * M ? 6 : 0),
      send: () => {}, wake: () => {},
      piece: (id) => pieces.get(id),
      input: { held: (c) => held.includes(c), turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose,
      ground: () => road,
      rate: () => rate,
      fx: {
        day: () => 1, rain: () => 0, surface: () => 6,
        track: (i, p, s) => { tracks.push({ i, x: p[0] - moved(), s }) },
        lift: (i) => { lifted.add(i) },
        smoke: (p, _v, l) => { smokes.push({ x: p[0] - moved(), l }) },
        sparks() {}, exhaust() {}, engine() {}, crash() {},
      },
    })
    const done = aliveFx.spawn(making)
    const com = making.size.map((s) => s / 2), at = [x0 + com[0], road * M + com[1], z0 + com[2]]
    pieces.set(1, { pos: [...at], rot: [0, 0, 0, 1], cell: 1, born: { id: 1, cells: 1, low: [...making.low], size: [...making.size], com: [...com], faces: new Uint32Array(0) }, destroy() {} })
    aliveFx.heard(said(1), told)
    start = pieces.get(1).pos[0]
    const prius = await done
    aliveFx.mount(prius)
    aliveFx.heard(said(0), {
      ...told,
      live: [{ id: 1, speed, feet: 4, touches: 0, go: 1, turn: 0, rise: held.includes('Space') ? 1 : 0, aloft: false, boosting: false, launching: false, boost: 1, burnout, detachedWheels: 0, frame: [0, 0, 0, 1] }],
    })
    // Rolling along x at `speed` cells a second (the page reads the speed from where the piece goes).
    for (let f = 0; f < 20; f++) { pieces.get(1).pos[0] += speed / 60; aliveFx.frame(1 / 60) }
    const frontX = x0 + 35.0, rearX = x0 + 9.2
    const rearTracks = tracks.filter((t) => Math.abs(t.x - rearX) < 1)
    const frontTracks = tracks.filter((t) => Math.abs(t.x - frontX) < 1)
    const rearSmokes = smokes.filter((s) => Math.abs(s.x - rearX) < 1)
    const frontSmokes = smokes.filter((s) => Math.abs(s.x - frontX) < 1)
    return { rearTracks: rearTracks.length, frontTracks: frontTracks.length, rearSmokes: rearSmokes.length, frontSmokes: frontSmokes.length }
}
  const pinnedFx = await fxWith(['KeyW', 'Space'])
  check(
    pinnedFx.rearTracks > 0 && pinnedFx.frontTracks === 0 && pinnedFx.rearSmokes > 0 && pinnedFx.frontSmokes === 0,
    `AWD burnout FX on rear wheels only (tracks rear=${pinnedFx.rearTracks} front=${pinnedFx.frontTracks}, smoke rear=${pinnedFx.rearSmokes} front=${pinnedFx.frontSmokes})`,
  )
  const fadingFx = await fxWith(['KeyW'])
  check(
    fadingFx.frontTracks === 0 && fadingFx.frontSmokes === 0,
    `a fading burnout leaves the front wheels clean (tracks front=${fadingFx.frontTracks}, smoke front=${fadingFx.frontSmokes}; rear ${fadingFx.rearTracks}/${fadingFx.rearSmokes})`,
  )
  // Rolling at 30 cells a second with throttle and handbrake: past the core's own burnout (it pins the fronts only
  // below 18), so the rear handbrake's slip must not smoke or mark the front wheels (#349 review).
  const rollingFx = await fxWith(['KeyW', 'Space'], 30, 0)
  check(
    rollingFx.frontTracks === 0 && rollingFx.frontSmokes === 0,
    `handbrake at speed leaves the front wheels clean (tracks front=${rollingFx.frontTracks}, smoke front=${rollingFx.frontSmokes}; rear ${rollingFx.rearTracks}/${rollingFx.rearSmokes})`,
  )
  // #414: tyre smoke spawns on world time. A burnout in a frozen world puts out none; in slow motion, fewer.
  const frozenFx = await fxWith(['KeyW', 'Space'], 0, 0.9, 0)
  const slowFx = await fxWith(['KeyW', 'Space'], 0, 0.9, 0.25)
  check(
    frozenFx.rearSmokes === 0 && slowFx.rearSmokes > 0 && slowFx.rearSmokes < pinnedFx.rearSmokes,
    `tyre smoke spawns on world time (rear smokes at rate 1: ${pinnedFx.rearSmokes}, 0.25: ${slowFx.rearSmokes}, 0: ${frozenFx.rearSmokes})`,
  )
}

// 9. When the vehicle being driven breaks (`told.broke`), the HUD tells the driver it was wrecked (#364).
console.log('9. wrecked notice when ridden vehicle breaks')
{
  const h = harness()
  const making = { ...makeAwdCar(low()), name: 'beige SUV' }
  const com = making.size.map((s) => s / 2), at = [x0 + com[0], road * M + com[1], z0 + com[2]]
  const suv = await h.spawn(making, com, at)
  const bystander = await h.spawn({ ...making, name: 'parked saloon' }, com, [at[0] + 100, at[1], at[2]])
  h.alive.mount(suv)
  // A non-ridden car breaking says nothing to the driver.
  h.alive.heard(said(0), { ...told, broke: [bystander.id] })
  check(h.notices.length === 0 && h.alive.riding === suv, `a bystander breaking leaves the rider in their seat with no notice (${JSON.stringify(h.notices)})`)
  // Dismounting voluntarily says nothing.
  h.alive.mount(null)
  check(h.notices.length === 0, `getting off manually triggers no wrecked notice (${JSON.stringify(h.notices)})`)
  // Remount, then break the ridden vehicle: ends riding and tells the HUD it is wrecked.
  h.alive.mount(suv)
  h.alive.heard(said(0), { ...told, broke: [suv.id] })
  check(
    h.alive.riding === null && h.notices.length === 1 && /wrecked/i.test(h.notices[0]),
    `breaking the ridden vehicle ends riding and shows a wrecked notice (${JSON.stringify(h.notices)})`,
  )
}

// 9b. A race keeps its driver in (#704): while `race.keep` is on, the core is told to keep the driven car (a blow that
// would break it marks it wrecked, told.ts `wrecked`, and the race puts it back on the course); off, or driving
// another car, it is let go, so free roam breaks cars as in 9. A refit is a repair that leaves some wear spent.
console.log('9b. a race keeps the driven car')
{
  const h = harness()
  const making = { ...makeAwdCar(low()), name: 'racer' }
  const com = making.size.map((s) => s / 2), at = [x0 + com[0], road * M + com[1], z0 + com[2]]
  const car = await h.spawn(making, com, at)
  const other = await h.spawn({ ...making, name: 'spare' }, com, [at[0] + 100, at[1], at[2]])
  const keeps = () => h.sent.filter((a) => a.keep).map((a) => `${a.keep.id}:${a.keep.on}`)
  h.alive.mount(car)
  h.alive.frame(1 / 60)
  check(keeps().length === 0, `free roam: no car is kept (${keeps()})`)
  h.alive.race.keep = true
  h.alive.frame(1 / 60); h.alive.frame(1 / 60)
  check(keeps().join() === `${car.id}:true`, `a race keeps the driven car, told once (${keeps()})`)
  h.alive.heard(said(0), { ...told, live: [{ ...told.live?.[0], id: car.id, wrecked: true, needsRepair: true, frame: [0, 0, 0, 1] }] })
  check(h.alive.riding === car && car.state?.wrecked === true && h.notices.length === 0, 'a kept car told wrecked keeps its driver, with no wrecked notice')
  // R (and the Repair button) repair nothing in a race: the race's repair is its reset, partial (#704).
  const repairs = () => h.sent.filter((a) => a.repair === car.id).length
  const mountedKeys = () => h.modes.findLast((mode) => mode.name === 'mounted')
  const before = repairs()
  mountedKeys()?.key('KeyR', { repeat: false })
  check(repairs() === before, `in a race R repairs nothing (${repairs() - before} repairs asked)`)
  h.alive.refit(car, 0.5)
  check(h.sent.some((a) => a.repair === car.id && a.wear?.id === car.id && a.wear.wear === 0.5), 'a refit asks for a repair leaving half the wear')
  h.alive.mount(other)
  h.alive.frame(1 / 60)
  check(keeps().slice(1).join() === `${car.id}:false,${other.id}:true`, `driving another car moves the keep to it (${keeps()})`)
  h.alive.race.keep = false
  h.alive.frame(1 / 60)
  check(keeps().at(-1) === `${other.id}:false`, `the race over, the car is let go and breaks as any other (${keeps()})`)
  const otherRepairs = () => h.sent.filter((a) => a.repair === other.id).length, was = otherRepairs()
  mountedKeys()?.key('KeyR', { repeat: false })
  check(otherRepairs() === was + 1, 'out of a race R repairs the car as before')
}

// 7. One seat, two pages (#410): in a shared world the world says whether there is a seat. Got on at once as ever; told
// no (someone else rides it, it is gone, the world has stopped), the page sets the rider down and says why. Unheard,
// or with no world at all, nothing is undone.
console.log('7. the world says whether there is a seat')
for (const [answer, stays, words] of [['full', false, /Someone else is driving/], ['far', false, /still catching up with where you are/], ['gone', false, /not there any more/], ['down', false, /world has stopped/], ['unheard', true, null], ['ok', true, null], [null, true, null]]) {
  const asked = []
  const world = answer === null ? null : { ride: (ref, on) => { asked.push([ref, on]); return Promise.resolve(answer) }, drive() {}, onliving: null, fetch: () => Promise.reject(new Error('no')), base: '' }
  const h = harness({ world })
  const making = makeAwdCar(low())
  const thing = await h.spawn(making, making.size.map((v) => v / 2), [x0 + 10, road * M + 6, z0 + 5])
  thing.ref ??= 'kart-1'
  if (world) world.on = true
  h.alive.mount(thing)
  await new Promise((r) => setTimeout(r, 10))
  const riding = h.alive.riding === thing, said = h.notices.join(' | ')
  check(riding === stays && (words ? words.test(said) : said === '') && (world ? asked.some(([ref, on]) => ref === thing.ref && on) : true), `${answer === null ? 'no world' : `the world says ${answer}`}: ${stays ? 'still riding' : 'set down'} (${riding ? 'riding' : 'on foot'})${said ? `, told "${said}"` : ', nothing said'}`)
}

// 10. Real shared server path (#410): world.mjs -> serve.mjs -> link.ts -> living.ts on the two-seat coupe (`car()`).
// When one page is driving it, a second page cannot also take it (pages have no passenger mode): the world refuses
// with 409, link.ts reads 'full', living.ts sets the second page down and shows the reason. Once the first gets off,
// the second can drive it.
console.log('10. real shared server refuses a second page on an occupied two-seat car')
{
  const file = join(mkdtempSync(join(tmpdir(), 'engine-riding-')), 'world.log')
  const server = await serve('/dev/null', ['--world', file])
  const rowsOf = (m) => {
    const [w, h, d] = m.size, [lx, ly, lz] = m.low, out = []
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) {
      let x = 0
      while (x < w) {
        const k = m.cells[(y * d + z) * w + x]
        if (!k) { x++; continue }
        let e = x + 1
        while (e < w && m.cells[(y * d + z) * w + e] === k) e++
        out.push(lx + x, lx + e, ly + y, lz + z, k)
        x = e
      }
    }
    return out
  }
  try {
    const base = `${server.url}/world`
    const ben = link(base, { fetch: globalThis.fetch.bind(globalThis), you: 'ben-page', pin: null, lost() {} })
    const ada = link(base, { fetch: globalThis.fetch.bind(globalThis), you: 'ada-page', pin: null, lost() {} })
    await Promise.all([
      fetch(`${base}/here`, { method: 'POST', body: JSON.stringify({ by: ben.me, name: 'Ben', at: [x0, 180, z0], yaw: 0, seq: Date.now() }) }),
      fetch(`${base}/here`, { method: 'POST', body: JSON.stringify({ by: ada.me, name: 'Ada', at: [x0, 180, z0], yaw: 0, seq: Date.now() }) }),
    ])
    const carMake = live.car([x0, 180, z0])
    const r = rowsOf(carMake)
    const ref = 'car-shared-1'
    const spawned = await fetch(`${base}/ask`, {
      method: 'POST',
      body: JSON.stringify({
        by: ada.me,
        edit: [1, r.length / 5, ...r],
        release: [carMake.low[0] - 2, carMake.low[1] + 1, carMake.low[2]],
        thing: {
          id: ref, name: carMake.name, wish: '',
          at: [carMake.low[0] + (carMake.size[0] >> 1), carMake.low[1], carMake.low[2] + (carMake.size[2] >> 1)],
          size: carMake.size, facing: 'east',
          controls: { scheme: 'drive', motor: carMake.motor, seats: carMake.seats, size: carMake.size },
        },
      }),
    })
    check(spawned.status === 202 && carMake.seats.length === 2, `spawned real two-seat car (${carMake.seats.length} seats, status ${spawned.status})`)
    // Wait for the world process to bring the car alive before riding it.
    let benFirst = 'gone'
    for (let i = 0; i < 40 && benFirst !== 'ok'; i++) {
      benFirst = await ben.ride(ref, true)
      if (benFirst !== 'ok') await new Promise((done) => setTimeout(done, 50))
    }
    check(benFirst === 'ok', `first page mounts the two-seat car (${benFirst})`)
    // Second page mounts through real living.ts + real link.ts against the running server.
    let worldOn = false
    const adaWorld = {
      get on() { return worldOn },
      set on(v) { worldOn = v },
      ride: (id, on) => ada.ride(id, on),
      drive() {},
      onliving: null,
      fetch: (...args) => ada.fetch(...args),
      base: ada.base,
    }
    const h = harness({ world: adaWorld })
    const thing = await h.spawn(carMake, carMake.size.map((v) => v / 2), [x0 + 21, road * M + 6, z0 + 9])
    thing.ref = ref
    adaWorld.on = true
    h.alive.mount(thing)
    for (let i = 0; i < 40 && h.alive.riding === thing; i++) await new Promise((done) => setTimeout(done, 25))
    const refusedSaid = h.notices.join(' | ')
    check(h.alive.riding === null && /Someone else is driving/.test(refusedSaid), `second page is set down on the real server and told why (riding=${!!h.alive.riding}, said="${refusedSaid}")`)
    // First page gets off; second page can now take the wheel.
    const benOff = await ben.ride(ref, false)
    h.notices.length = 0
    h.alive.mount(thing)
    await new Promise((done) => setTimeout(done, 150))
    check(benOff === 'ok' && h.alive.riding === thing && h.notices.length === 0, `after first page gets off (${benOff}), second page rides with no refusal (riding=${h.alive.riding === thing}, notices=${JSON.stringify(h.notices)})`)
  } finally {
    server.stop()
  }
}

console.log('11. Repair reaches the mover and clears the paint on acknowledgement')
{
  const h = harness()
  const making = withFine(live.car(low()))
  const com = making.size.map(v => v / 2), at = low().map((v, a) => v + com[a])
  const thing = await h.spawn(making, com, at)
  h.alive.hit(thing, [at[0] + 16, at[1], at[2]], [1, 0, 0], 105, 8000)
  const state = h.alive.damage(thing)
  check(state?.impactCount === 1, 'the car starts with a crash impact')
  const center = [state.impacts[0], state.impacts[1], state.impacts[2]], fine = making.fine[0]
  const crop = [3, 0, 1], born = h.pieces.get(thing.id).born
  h.alive.heard(said(), { ...told, born: [{ ...born, carved: true, low: born.low.map((v, a) => v + crop[a]) }] })
  const rebased = h.alive.damage(thing)
  check(rebased?.impactCount === 1 &&
    [0, 1, 2].every((a) => Math.abs(rebased.impacts[a] - (center[a] / fine.per + fine.low[a] - crop[a])) < 1e-5),
  'a BORN update for a cropped car retains its impact in the new grid')
  const worn = await h.spawn(making, com, at)
  h.alive.hit(worn, [at[0] + 16, at[1], at[2]], [1, 0, 0], 105, 8000)
  h.alive.mount(worn)
  const mounted = h.modes.findLast(mode => mode.name === 'mounted')
  check(mounted?.key('KeyR', { repeat: false }) && h.sent.some(ask => ask.repair === worn.id),
    'KeyR sends the solver the id of the car to repair')
  check(h.alive.damage(worn)?.impactCount === 1, 'the look waits for the repair acknowledgement')
  h.alive.heard({ ...said(), repaired: worn.id }, told)
  check(h.alive.damage(worn)?.impactCount === 0, 'the repair acknowledgement clears the impact')
}

// 12. The line that names the key is put away only once the player is in (#1277): not by a seat the world refuses,
// nor by one the game put them in itself.
console.log('12. a first entry is a seat the player asked for and got')
{
  const seat = async (answer, opts) => {
    const world = { ride: () => Promise.resolve(answer), drive() {}, onliving: null, fetch: () => Promise.reject(new Error('no')), base: '' }
    const h = harness({ world })
    const making = makeAwdCar(low())
    const thing = await h.spawn(making, making.size.map((v) => v / 2), [x0 + 10, road * M + 6, z0 + 5])
    thing.ref ??= 'kart-1'
    world.on = true
    h.alive.mount(thing, opts)
    await new Promise((r) => setTimeout(r, 10))
  }
  for (const answer of ['full', 'gone', 'down', 'unheard']) {
    await seat(answer, { byPlayer: true })
    check(!hasEntered(), `the world says ${answer}: not counted`)
  }
  await seat('ok', undefined)
  check(!hasEntered(), 'a seat the game gave unasked: not counted')
  await seat('ok', { byPlayer: true })
  check(hasEntered(), 'a seat asked for and given: counted')
}

// 13. Reach is measured from the vehicle's box, wherever its middle of mass is (#1277).
console.log('13. a vehicle is in reach by its body, not its middle of mass')
{
  const stood = [0, road * M, 0]
  const h = harness({ body: () => stood })
  const making = makeAwdCar(low())
  const [w, , d] = making.size, alongX = making.motor.front < 2
  const com = making.size.map((v) => v / 2)
  com[alongX ? 0 : 2] -= 4
  const at = [x0 + com[0], road * M + com[1], z0 + com[2]]
  const thing = await h.spawn(making, com, at)
  // 18 cells off the end of the box that is away from the mass, looking back at it: 22 from a box set about the mass.
  const mid = [x0 + w / 2, road * M, z0 + d / 2]
  stood[0] = alongX ? mid[0] + w / 2 + 18 : mid[0]
  stood[2] = alongX ? mid[2] : mid[2] + d / 2 + 18
  h.pose.x = stood[0] / M; h.pose.y = road + 1.7; h.pose.z = stood[2] / M
  h.pose.yaw = alongX ? -Math.PI / 2 : 0
  h.alive.frame(1 / 60)
  check(h.alive.near === thing, `18 cells from its far end it can be got into (near: ${h.alive.near ? 'yes' : 'no'})`)
}

// 14. A car held by a garage bay or Auto Store keeps its handbrake clamped even while player movement is blocked (#2061).
console.log('14. race.hold keeps the handbrake on while movementBlocked is active')
{
  const h = harness()
  const making = makeAwdCar(low())
  const thing = await h.spawn(making, making.size.map((v) => v / 2), [x0 + 10, road * M + 6, z0 + 5])
  h.alive.mount(thing)
  h.alive.race.hold = true
  h.input.movementBlocked = true
  h.sent.length = 0
  h.alive.frame(1 / 60)
  const drive = h.sent.findLast((ask) => ask.drive)?.drive
  check(drive?.go === 0 && drive?.turn === 0 && drive?.rise === 1, `held + movementBlocked sends handbrake rise=1 with zero gas/steer (got ${JSON.stringify(drive)})`)
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('riding: ok')
process.exit(0)
