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
const harness = ({ road = 15.6, walls = () => false, world = null } = {}) => {
  const pieces = new Map(), looks = [], notices = []
  const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
  const opts = {
    body: () => null,
    kind: (x, y, z) => (walls(x, y, z) ? 6 : y < road * M ? 6 : 0),
    send: () => {}, wake: () => {},
    piece: (id) => pieces.get(id),
    look: (kinds, size) => { looks.push(kinds); return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} } },
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice(text) { notices.push(text) } },
    pose,
    ground: () => road,
  }
  // (A world that is there only once `world.on`: a thing is spawned as one alone, then got on in a shared world.)
  if (world) Object.defineProperty(opts, 'world', { get: () => (world.on ? world : null) })
  const alive = live.living(opts)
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
  return { alive, pieces, looks, notices, pose, spawn }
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

// 7. Drawn wheel steering uses the physics core's reported steer_rad without re-deriving or clipping at 0.58 (#333 item 6).
console.log('7. core-reported wheel steering angle')
{
  Object.assign(globalThis, {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    GPUBufferUsage: { VERTEX: 1, COPY_DST: 2, UNIFORM: 4 },
  })
  const noop = () => ({})
  const renderer = await wheels.wheels({
    createShaderModule: () => ({ getCompilationInfo: () => ({ messages: [] }) }),
    createBindGroupLayout: noop, createPipelineLayout: noop, createRenderPipelineAsync: noop,
    createBuffer: noop, createBindGroup: noop, queue: { writeBuffer: noop },
  }, 'rgba8unorm', {})
  const h = harness()
  const making = { ...buildDeliveryVehicle('prius', defaultUpgrades()), low: low() }
  const thing = await h.spawn(making, making.size.map((s) => s / 2), [x0 + 22, road * M + 7, z0 + 9])
  // Simulate LIVE telemetry from core reporting steer_rad = 0.21 rad at top speed (vs steerInput = 1.0).
  h.alive.heard(said(0), {
    ...told,
    live: [{ id: thing.id, speed: 435, feet: 4, touches: 0, go: 1, turn: 1, rise: 0, aloft: false, boosting: false, launching: false, boost: 1, burnout: 0, detachedWheels: 0, detachedPanels: 0, frame: [0.21, 0, 0, 1] }],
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

  // Living.ts burnout smoke and skidmarks: while the core pins the fronts (W + Space at a standstill) only the rear
  // wheels smoke and mark; as a released burnout's charge fades (W alone) the still front wheels stay clean too.
  const fxWith = async (held, speed = 0, burnout = 0.9) => {
    const tracks = [], smokes = [], lifted = new Set()
    // How far the car has rolled since it was put down, so marks are read against where its wheels are now.
    let start = null
    const moved = () => { const p = pieces.get(1); return p && start !== null ? p.pos[0] - start : 0 }
    const pieces = new Map()
    const pose = { x: 0, y: 40, z: 0, yaw: 0, pitch: 0 }
    const aliveFx = live.living({
      body: () => null,
      kind: (x, y, z) => (y < road * M ? 6 : 0),
      send: () => {}, wake: () => {},
      piece: (id) => pieces.get(id),
      input: { held: (c) => held.includes(c), turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
      hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
      pose,
      ground: () => road,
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
      live: [{ id: 1, speed, feet: 4, touches: 0, go: 1, turn: 0, rise: held.includes('Space') ? 1 : 0, aloft: false, boosting: false, launching: false, boost: 1, burnout, detachedWheels: 0, detachedPanels: 0, frame: [0, 0, 0, 1] }],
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
}

// 9. When the vehicle being driven breaks (`told.broke`), the HUD tells the driver it was wrecked (#364).
console.log('9. wrecked notice when ridden vehicle breaks')
{
  const h = harness()
  const making = { ...buildDeliveryVehicle('prius', defaultUpgrades()), name: 'beige SUV', low: low() }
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

// 7. One seat, two pages (#410): in a shared world the world says whether there is a seat. Got on at once as ever; told
// no (someone else rides it, it is gone, the world has stopped), the page sets the rider down and says why. Unheard,
// or with no world at all, nothing is undone.
console.log('7. the world says whether there is a seat')
for (const [answer, stays, words] of [['full', false, /Someone else is driving/], ['gone', false, /not there any more/], ['down', false, /world has stopped/], ['unheard', true, null], ['ok', true, null], [null, true, null]]) {
  const asked = []
  const world = answer === null ? null : { ride: (ref, on) => { asked.push([ref, on]); return Promise.resolve(answer) }, drive() {}, onliving: null, fetch: () => Promise.reject(new Error('no')), base: '' }
  const h = harness({ world })
  const making = { ...buildDeliveryVehicle('prius', defaultUpgrades()), low: low() }
  const thing = await h.spawn(making, making.size.map((v) => v / 2), [x0 + 10, road * M + 6, z0 + 5])
  thing.ref ??= 'kart-1'
  if (world) world.on = true
  h.alive.mount(thing)
  await new Promise((r) => setTimeout(r, 10))
  const riding = h.alive.riding === thing, said = h.notices.join(' | ')
  check(riding === stays && (words ? words.test(said) : said === '') && (world ? asked.some(([ref, on]) => ref === thing.ref && on) : true), `${answer === null ? 'no world' : `the world says ${answer}`}: ${stays ? 'still riding' : 'set down'} (${riding ? 'riding' : 'on foot'})${said ? `, told "${said}"` : ', nothing said'}`)
}

// 10. #414: engine smoke spawn dt passed to fx.engine scales with world rate (slow-mo and frozen world).
console.log('10. engine smoke spawns on world time')
{
  const pieces = new Map(), engineDts = []
  let worldRate = 1
  const pose = { x: x0 / M, y: road + 2, z: z0 / M, yaw: 0, pitch: 0 }
  const making = { ...buildDeliveryVehicle('prius', defaultUpgrades()), low: low() }
  const aliveRate = live.living({
    body: () => null,
    kind: (x, y, z) => (y < road * M ? 6 : 0),
    send: () => {}, wake: () => {},
    piece: (id) => pieces.get(id),
    look: (_kinds, size) => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, deform: { hoodDamage: 0.8 }, born: { id: 0, cells: 1, low: [0, 0, 0], size: [...size], com: [0, 0, 0], faces: new Uint32Array(0) }, destroy() {} }),
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' },
    hud: { panel: element, cue: () => ({ remove() {} }), card() {}, notice() {} },
    pose,
    ground: () => road,
    rate: () => worldRate,
    fx: {
      day: () => 1, rain: () => 0, surface: () => 6,
      track() {}, lift() {}, smoke() {}, sparks() {}, exhaust() {}, crash() {},
      engine: (_at, _level, dt) => { engineDts.push(dt) },
    },
  })
  const com = making.size.map((s) => s / 2), at = [x0 + com[0], road * M + com[1], z0 + com[2]]
  const done = aliveRate.spawn(making)
  pieces.set(1, { pos: [...at], rot: [0, 0, 0, 1], cell: 1, born: { id: 1, cells: 1, low: [...making.low], size: [...making.size], com: [...com], faces: new Uint32Array(0) }, destroy() {} })
  aliveRate.heard(said(1), told)
  await done
  await new Promise((r) => setTimeout(r, 20))
  const rawDt = 1 / 60
  for (const r of [1, 0.25, 0]) {
    worldRate = r
    aliveRate.frame(rawDt)
  }
  check(
    engineDts.length === 3
      && Math.abs(engineDts[0] - rawDt) < 1e-9
      && Math.abs(engineDts[1] - rawDt * 0.25) < 1e-9
      && engineDts[2] === 0,
    `fx.engine dt scales with world rate (got [${engineDts.map((d) => d.toFixed(6)).join(', ')}], expected [${rawDt.toFixed(6)}, ${(rawDt * 0.25).toFixed(6)}, 0.000000])`,
  )
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('riding: ok')
