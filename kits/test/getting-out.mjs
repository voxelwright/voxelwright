// Out of a car and onto one's feet with no cut the player did not ask for (#1924). A car wrecked at 144 km/h set its
// driver down with two: the speed zoom went in one frame, and the eye was drawn once from inside the new body's head,
// in the frame between the mover's making the body and its saying where that is.
//
//   node ../kits/test/getting-out.mjs
import { createLab, FLAT_STRIP, loadCar, openCore, PAD_Y } from '../../engine/test/lib/drive-lab.mjs'

const stubElement = () => ({ firstChild: { data: '' }, hidden: false, textContent: '', innerHTML: '', dataset: {}, className: '', style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, append() {}, appendChild() {}, replaceChildren() {}, remove() {}, setAttribute() {}, addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(), querySelectorAll: () => Array.from({ length: 24 }, stubElement), checkVisibility: () => true })
globalThis.document ??= { documentElement: stubElement(), head: stubElement(), body: stubElement(), createElement: stubElement, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, hidden: false }
globalThis.window ??= globalThis
globalThis.innerWidth = 1280
globalThis.innerHeight = 720
globalThis.addEventListener ??= () => {}
globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { living } = await import('../vehicles/living/controller.ts')
const { car } = await import('../../engine/page/living.ts')
const { person } = await import('../../engine/page/person.ts')
const { createToldScratch } = await import('../../engine/page/told.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const input = { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => true, top: 'moving', locked: false, always() {}, use() {}, hold() {}, thumb: null, stickSide: 'left' }
const hud = { panel: () => stubElement(), cue: () => ({ remove() {} }), card() {}, notice() {} }

// 1. Wrecked at speed: the wide lens comes in over some frames, and all the way.
/** Someone at the wheel of a car. `is.fov`: how much wider the lens is; `is.handed`: the eye its leaver was told of; `key`: a key pressed at the wheel. */
const driver = async (making = car([0, 0, 0]), onDrive = () => {}) => {
  const is = { body: null, fov: 0, handed: null, key: () => {} }
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const sys = living({
    body: () => null, person: () => false, kind: () => 0, wake() {}, hud,
    input: { ...input, push: (layer) => { if (layer.name === 'mounted') is.key = layer.key; return () => {} } },
    send: (ask) => {
      if (ask.drive) onDrive(ask.drive)
      if (!ask.spawn) return
      const { size, low } = ask.spawn, com = size.map((v) => v / 2)
      is.body = { pos: low.map((v, i) => v + com[i]), rot: [0, 0, 0, 1], cell: 1, destroy() {}, born: { low: [...low], com, size, faces: new Uint32Array(0) } }
      const { told } = createToldScratch()
      told.born.push({ id: 40, cells: 100, low, size, com, faces: new Uint32Array(0) })
      queueMicrotask(() => sys.heard({ spawned: 40 }, told))
    },
    piece: (id) => (id === 40 ? is.body : undefined),
    look: (kinds, size) => ({ born: { low: [0, 0, 0], com: [0, 0, 0], size, faces: new Uint32Array(0) }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} }),
    lens: (add) => { is.fov = add },
    ridden: (on, eye) => { if (!on) is.handed = eye },
    ground: () => 0, made: () => [], pose, seat: true,
  })
  const thing = await sys.spawn(making)
  sys.mount(thing)
  return { is, sys, thing, pose }
}
for (const fps of [30, 60]) {
  const { is, sys, thing, pose } = await driver()
  const ahead = sys.where(thing).front
  for (let i = 0; i < fps * 3; i++) { for (let k = 0; k < 3; k++) is.body.pos[k] += ahead[k] * 400 / fps; sys.frame(1 / fps) }
  const fast = is.fov, drawn = [pose.x, pose.y, pose.z]
  const { told } = createToldScratch()
  told.broke.push(40)
  sys.heard({}, told)
  const steps = []
  for (let i = 0, was = fast; i < fps * 2; i++) { sys.frame(1 / fps); steps.push(Math.abs(was - is.fov)); was = is.fov }
  const worst = Math.max(...steps)
  const { handed, fov } = is
  check(handed && Math.hypot(handed.x - drawn[0], handed.y - drawn[1], handed.z - drawn[2]) < 1e-6, 'the body set down is told where the eye was')
  check(sys.riding === null && fast > 5, `at 144 km/h the lens is ${fast.toFixed(1)} degrees wider, and the wreck sets the driver down`)
  check(worst < fast * 0.3 && fov === 0, `on foot it comes back by ${worst.toFixed(1)} degrees a frame at the most at ${fps} fps, to ${fov}`)
}

// #2267. Feed the local controller's dismount commands back into the real solver.
// Neutral coasts for over 60 m in five seconds from 72 km/h on this road.
{
  const lab = createLab(openCore(), FLAT_STRIP), making = loadCar('steiner')
  const id = lab.spawn(making, [100, PAD_Y + 1, 4000])
  const { sys, thing } = await driver({ ...making, low: [0, 0, 0] }, input => {
    if (input.id === thing.id) lab.drive(id, input.go, input.turn, input.rise)
  })
  const { told } = createToldScratch()
  let s = lab.settle(id)
  for (let i = 0; i < 420 && s.speed < 200; i++) s = lab.step(id, 1)
  check(s.speed >= 200, 'the car reaches 72 km/h before dismount')
  const start = s.pos[0]
  sys.mount(null)
  for (let i = 0; i < 300; i++) {
    const reply = lab.advance()
    told.live = reply.live.map(l => ({ ...l, id: thing.id }))
    sys.heard({ step: true, steps: 2 }, told)
  }
  const metres = (s.pos[0] - start) / 10
  check(Math.abs(s.speed) < 1 && metres > 0 && metres < 35,
    `dismounted car stops within 35 m and 5 s (travel ${metres.toFixed(1)} m, speed ${(s.speed / 10).toFixed(2)} m/s)`)
}

// ... and it is told only from behind the car. From the bonnet, the bumper, the seat or a cinema shot the eye is cut to: the way
// from there goes through the car.
{
  const said = []
  for (let presses = 0; presses < 6; presses++) {
    const { is, sys } = await driver()
    for (let n = 0; n < presses; n++) is.key('KeyC')
    const view = sys.inside ? 'seat' : null
    for (let i = 0; i < 60; i++) sys.frame(1 / 60)
    sys.mount(null)
    said.push(`${view ?? presses}:${is.handed ? 'glides' : 'cut'}`)
  }
  check(said.join(' ') === '0:glides 1:glides 2:cut 3:cut seat:cut 5:cut', `out of each view C goes round: ${said.join(' ')}`)
}

// 2. Set down, the eye is behind where the body will stand from the first frame, whatever the mover has said of it yet.
{
  const pose = { x: 100, y: 20, z: 100, yaw: 0.4, pitch: -0.1 }
  const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  const head = [pose.x, pose.y, pose.z], from = () => Math.hypot(pose.x - head[0], pose.y - head[1], pose.z - head[2])
  me.walk(true)
  me.frame(1 / 60)
  const asked = from()
  const { told } = createToldScratch()
  told.figures.push({ id: 7, com: [2, 8, 1] })
  // (Back to the head, as the next car's door leaves it, so that a frame which places no eye shows.)
  Object.assign(pose, { x: head[0], y: head[1], z: head[2] })
  me.heard({ figure: 7, bodies: 1 }, told)
  check(me.id === 7 && me.feet === null, 'the body is made, and nobody has said where it is')
  me.frame(1 / 60)
  check(asked > 2 && Math.abs(from() - asked) < 1e-6, `the eye stands ${asked.toFixed(2)} m behind its head while it is asked for, and ${from().toFixed(2)} m once it is made`)
}

// 3. The eye comes in from where the car's was, over some frames, to the same place; not through a wall, and not across a street.
{
  const setDown = (from, kind = () => 0, fps = 30) => {
    const pose = { x: 100, y: 20, z: 100, yaw: 0.4, pitch: -0.1 }
    const me = person({ send() {}, wake() {}, own: false, kind, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true, false, from)
    const eyes = from ? [[from.x, from.y, from.z]] : []
    for (let i = 0; i < fps * 2; i++) { me.frame(1 / fps); eyes.push([pose.x, pose.y, pose.z]) }
    return { eyes, steps: eyes.slice(1).map((e, i) => Math.hypot(...e.map((v, a) => v - eyes[i][a]))) }
  }
  const own = setDown(undefined).eyes.at(-1), car = { x: own[0] - 5, y: own[1] + 0.5, z: own[2] + 1.6 }
  for (const fps of [30, 60]) {
    const { eyes, steps } = setDown(car, undefined, fps), gone = Math.hypot(car.x - own[0], car.y - own[1], car.z - own[2])
    check(Math.max(...steps) < gone * 0.35 && Math.hypot(...eyes.at(-1).map((v, a) => v - own[a])) < 1e-6, `out of a car ${gone.toFixed(1)} m away at ${fps} fps the eye moves ${Math.max(...steps).toFixed(2)} m a frame at the most, to its own place`)
  }
  const wall = (x) => (x === Math.round(own[0] * 10) - 12 ? 1 : 0)
  const walled = setDown(car, wall).eyes.slice(1)
  check(walled.every((e) => e[0] * 10 > Math.round(own[0] * 10) - 11), 'with a wall between, it is never drawn from behind it')
  // What a wall took off it does not spring back as the wall goes by.
  for (const fps of [30, 60]) {
    const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: -0.105 }, post = (x, y, z) => (x === 990 && z >= 1025 && z <= 1035 ? 1 : 0)
    const me = person({ send() {}, wake() {}, own: false, kind: post, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true, false, { x: 97.85, y: 20.55, z: 106.56 })
    const z = []
    for (let i = 0; i < fps; i++) { me.frame(1 / fps); z.push(pose.z) }
    const back = Math.max(...z.slice(1).map((v, i) => v - z[i]))
    check(back < 0.6, `past a post at ${fps} fps it goes back out by ${back.toFixed(2)} m a frame at the most`)
  }
  // Through a scope there is no glide, and none is left over for after; and a figure the eye is in is not drawn.
  {
    const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: -0.105 }
    const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true, false, { x: 98, y: 20, z: 106.5 })
    me.frame(1 / 60)
    me.scoped = true
    for (let i = 0; i < 20; i++) me.frame(1 / 60)
    me.scoped = false
    me.frame(1 / 60)
    const at = [pose.x, pose.y, pose.z]
    me.frame(1 / 60)
    check(Math.hypot(pose.x - at[0], pose.y - at[1], pose.z - at[2]) < 1e-6, 'a scope ends the glide, and it does not go on after')
  }
  // The figure is drawn by how far off the eye is, not by how far it is going to be: from inside it, it is not.
  {
    const pose = { x: 100, y: 20, z: 100, yaw: 0, pitch: -0.105 }
    const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true, false, { x: 100, y: 20, z: 99.15 })
    const worst = []
    for (let i = 0; i < 30; i++) { me.frame(1 / 60); worst.push(Math.abs(me.back / 10 - Math.hypot(pose.x - 100, pose.y - 20, pose.z - 100))) }
    check(Math.max(...worst) < 1e-6, 'it says how far the eye drawn is from the head, all the way')
  }
  const far = setDown({ x: own[0] + 30, y: own[1], z: own[2] })
  check(Math.hypot(...far.eyes[1].map((v, a) => v - own[a])) < 1e-6, 'from 30 m off it is a cut, not a flight')
}

// 4. F in a rolling car stops it and then steps out (#1405). It used to set the driver on their feet beside it in one
// frame. Shift and W are the boost and the pedal at the wheel and a sprint on foot: held right through, they do neither
// to the car.
{
  const wheel = async (hooks = {}) => {
    const is = { body: null, key: () => {}, mode: null, drives: [], outs: 0, ridden: [], held: new Set() }
    const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
    const sys = living({
      body: () => null, person: () => false, kind: () => 0, wake() {}, hud,
      input: { ...input, held: (code) => is.held.has(code), push: (layer) => { if (layer.name === 'beside') is.beside = layer.key; if (layer.name !== 'mounted') return () => {}; is.key = layer.key; is.cameHeld = Boolean(layer.keepHeld); return () => { is.keptHeld = Boolean(layer.keepHeld) } } },
      send: (ask) => {
        if (ask.drive) is.drives.push(ask.drive)
        if (!ask.spawn) return
        const { size, low } = ask.spawn, com = size.map((v) => v / 2)
        is.body = { pos: low.map((v, i) => v + com[i]), rot: [0, 0, 0, 1], cell: 1, destroy() {}, born: { low: [...low], com, size, faces: new Uint32Array(0) } }
        const { told } = createToldScratch()
        told.born.push({ id: 40, cells: 100, low, size, com, faces: new Uint32Array(0) })
        queueMicrotask(() => sys.heard({ spawned: 40 }, told))
      },
      piece: (id) => (id === 40 ? is.body : undefined),
      look: (kinds, size) => ({ born: { low: [0, 0, 0], com: [0, 0, 0], size, faces: new Uint32Array(0) }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} }),
      ridden: (on, eye, keepHeld) => is.ridden.push([on, Boolean(keepHeld)]),
      exitWaits: (thing, now) => hooks.waits ? hooks.waits(thing, now) : !now && thing.state.horizontalSpeed > 3 && 'brake',
      exitDropped: () => { is.dropped = (is.dropped ?? 0) + 1 },
      onExit: () => { is.outs++; if (hooks.refuses) return false; sys.mount(null, { keepHeld: true }); return true },
      ground: () => 0, made: () => [], pose, seat: true,
    })
    const thing = await sys.spawn(car([0, 0, 0]))
    sys.mount(thing, hooks.held ? { keepHeld: true } : undefined)
    thing.state = { id: 40, speed: 0, horizontalSpeed: 0, feet: 4, touches: 0, frame: [0, 0, 1], roadPulse: 0 }
    return { is, sys, thing, go: (speed, sideways = 0) => { thing.state.speed = speed; thing.state.horizontalSpeed = Math.hypot(speed, sideways) } }
  }
  // #2590: whoever gets in with forward held drives off with it. The seat's own keys and the walker's both let it be, for that time only.
  for (const held of [true, false]) {
    const { is, sys } = await wheel({ held }), told = is.ridden.at(-1), came = is.cameHeld
    sys.mount(null)
    let mode = null, kept = null
    const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input: { ...input, push: (layer) => { mode = layer; return () => { kept = Boolean(mode.keepHeld) } } }, hud, pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
    me.walk(true); me.walk(false, false, undefined, held)
    check(came === held && told[0] && told[1] === held && is.keptHeld === false && kept === held, `keys held as they get in are ${held ? 'kept' : 'dropped'}`)
  }
  for (const [name, speed, sideways] of [['rolling forward', 60, 0], ['rolling back', -40, 0], ['sliding sideways', 0, 24]]) {
    const { is, sys, thing, go } = await wheel()
    is.held.add('KeyW').add('ShiftLeft')
    go(speed, sideways)
    for (let i = 0; i < 20; i++) sys.frame(1 / 60)
    is.drives.length = 0
    is.key('KeyF')
    let seconds = 0, early = false
    for (let v = speed, s = sideways; sys.riding && seconds < 5; seconds += 1 / 60) {
      sys.frame(1 / 60)
      if (!sys.riding) { early = Math.hypot(v, s) > 3; break }
      v -= Math.sign(v) * Math.min(Math.abs(v), 80 / 60); s -= Math.min(s, 40 / 60)
      go(v, s)
    }
    const { drives } = is, last = drives.at(-2) ?? {}
    check(!early && is.outs === 1 && sys.riding === null, `${name}, F stops the car before anyone gets out (${seconds.toFixed(2)} s)`)
    check(drives.length > 0 && drives.every((d) => !d.boost && d.go * Math.sign(speed) <= 0 && !(d.go && !speed)), `${name}, the held pedal and boost do nothing to it (${drives.length} asks)`)
    check(last.go === 0 && last.rise === 1, `${name}, the handbrake ends the stop, never reverse`)
    check(is.keptHeld === true && JSON.stringify(is.ridden.at(-1)) === '[false,true]', `${name}, the keys held at the wheel go to the body on foot`)
    check(thing.alive, `${name}, the car is left whole`)
  }
  const out = async (what, hooks, ready, ends = 2) => {
    const { is, sys, thing, go } = await wheel(hooks)
    go(60)
    is.key('KeyF')
    let frames = 0
    for (; sys.riding && frames < 400; frames++) { ready?.(is, frames, sys, thing); sys.frame(1 / 60) }
    check(frames < ends && sys.riding === null, `${what}, after ${frames} frames`)
    return { is, sys, thing, frames }
  }
  await out('a blocked landing is no slow roll: the ordinary way out, at once', { waits: () => false, refuses: true })
  await out('asked twice, the driver is out at once', { refuses: true }, (is, n) => { if (n === 5) is.key('KeyF') }, 8)
  const stuck = await out('a car that will not stop lets go in the end', { refuses: true }, undefined, 250)
  check(stuck.frames > 200, 'and not before it has had its chance')
  await out('off the road there is nothing to brake on', { refuses: true }, (is, n, sys, thing) => { thing.state.feet = 0 })
  // (A key held down comes again and again by itself: that is one wish, not a second.)
  const leant = await out('F held down is asked once: the car is still stopped for it', { refuses: true }, (is) => is.key('KeyF', { repeat: true }), 250)
  check(leant.frames > 200, 'and its repeats never throw the driver out of the rolling car')
  {
    const { is, sys, thing } = await wheel()
    is.key('KeyF')
    for (let i = 0; i < 10; i++) sys.frame(1 / 60)
    const afoot = sys.riding === null, took = is.beside?.('KeyF', { repeat: true })
    check(afoot && took === true && sys.riding === null, 'nor do they put the driver back in, beside the car with F still down')
    is.beside?.('KeyF', {})
    check(sys.riding === thing, 'the next press does')
  }
  const crest = await out('over a crest while braking, the driver is let go of in the air', { refuses: true }, (is, n, sys, thing) => { thing.state.feet = n < 12 ? 4 : 0 }, 30)
  check(crest.frames > 12, 'but not before it')
  const kerb = await out('a hop off a kerb is no flight', { refuses: true }, (is, n, sys, thing) => { thing.state.feet = n > 10 && n < 16 ? 0 : 4 }, 250)
  check(kerb.frames > 200, 'and the car is stopped as it was')
  // Too fast to stop for it, they make ready to jump: the car runs on by itself, with their feet off everything.
  {
    const { is, sys, thing, go } = await wheel({ waits: (_thing, now) => (is.asks.push(now), is.asks.length < 9 && 'coast') })
    is.asks = []
    is.held.add('KeyW').add('ShiftLeft')
    go(280)
    for (let i = 0; i < 20; i++) sys.frame(1 / 60)
    is.drives.length = 0
    is.key('KeyF')
    for (let i = 0; i < 30 && sys.riding; i++) { if (i === 4) is.key('KeyF'); sys.frame(1 / 60) }
    check(sys.riding === null && is.outs === 1 && is.asks.length === 9, `at speed they leave when they are ready (${is.asks.length} frames)`)
    check(is.drives.length > 0 && is.drives.every((d) => !d.boost && d.go === 0 && d.rise === 0), `and until then the held pedal, boost and brakes do nothing (${is.drives.length} asks)`)
    check(JSON.stringify(is.asks) === JSON.stringify([0, 0, 0, 0, 1, 0, 0, 0, 0].map(Boolean)), 'a second F says they will not wait')
  }
  {
    const { is, sys, thing, go } = await wheel()
    go(60)
    is.key('KeyF')
    for (let i = 0; i < 10; i++) sys.frame(1 / 60)
    const { told } = createToldScratch()
    sys.mount(null)
    sys.heard({}, told)
    const forced = is.outs
    sys.mount(thing)
    for (let i = 0; i < 60; i++) sys.frame(1 / 60)
    check(forced === 0 && sys.riding === thing && is.ridden.at(-2)[1] === false, 'set down by the game while braking, the wish to get out ends there and the keys are let go of')
  }
  // A retry or a recovery puts the car somewhere else with its driver in it: the wish was for where it was.
  {
    const { is, sys, thing, go } = await wheel()
    go(60)
    is.key('KeyF')
    for (let i = 0; i < 10; i++) sys.frame(1 / 60)
    const braking = is.drives.at(-1)?.rise === 1 || is.drives.at(-1)?.go < 0
    sys.place(thing, [400, 0, 400], [0, 0, 0, 1])
    go(0)
    for (let i = 0; i < 60; i++) sys.frame(1 / 60)
    check(braking && is.outs === 0 && sys.riding === thing && is.dropped === 1, 'put elsewhere by the game while braking, the driver stays at the wheel, and whoever makes them ready is told')
    is.key('KeyF')
    for (let i = 0; i < 10; i++) sys.frame(1 / 60)
    check(is.outs === 1 && sys.riding === null && is.dropped === 1, 'and gets out there when asked again')
  }
}

// 5. The eye goes on from where the getting out leaves it. It kept the place it had at the wheel two seconds before, and
// was thrown 4 m back there in one frame when the player had their feet again (#1405).
{
  const pose = { x: 100, y: 20, z: 100, yaw: 0.4, pitch: -0.1 }
  const me = person({ send() {}, wake() {}, own: false, kind: () => 0, input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true, false, { x: 96, y: 20.5, z: 101.6 })
  const at = [1000, 183.5, 1000], step = () => ({ at, yaw: 0, walking: 0, running: 0, pace: 0, stride: 0, enclosed: true, seatBlend: 0 })
  let eye = null
  for (let i = 0; i < 130; i++) { me.carEntryPose = step(); Object.assign(pose, { x: 95.4, y: 21, z: 103.2 }); eye = [pose.x, pose.y, pose.z] }
  me.carEntryPose = null
  const steps = []
  for (let i = 0; i < 90; i++) { me.frame(1 / 60); const now = [pose.x, pose.y, pose.z]; steps.push(Math.hypot(...now.map((v, a) => v - eye[a]))); eye = now }
  const gone = steps.reduce((a, b) => a + b)
  check(gone > 1 && Math.max(...steps) < gone * 0.25, `out of the car the eye glides ${gone.toFixed(1)} m to its place, ${Math.max(...steps).toFixed(2)} m a frame at the most`)
}

// 6. Off at once with the run held, in the first person too: round the open door, and the eye comes into the head from
// behind the body. It ran through the door, and the eye jumped 3.2 m in one frame.
for (const view of ['behind', 'head']) for (const fps of [30, 60]) {
  const COM = [2, 8, 1], at = [1000, 211.1, 1000], asks = []
  const pose = { x: 100, y: 22, z: 100, yaw: Math.PI / 2, pitch: -0.1 }
  const me = person({ send: (a) => asks.push(a), wake() {}, own: false, kind: () => 0, input: { ...input, held: (k) => k === 'KeyW' || k === 'ShiftLeft' }, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.view = view
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: 7, com: COM })
  me.heard({ figure: 7, bodies: 1 }, made)
  const { told } = createToldScratch()
  told.moves.push({ id: 7, pos: at, rot: [0, 0, 0, 1] })
  told.live.push({ id: 7, speed: 0, feet: 1, touches: 0, go: 0, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
  me.heard({ step: true, steps: 1, simDt: 1 / 60, poseHorizon: 0.1, bodies: 1 }, told)
  me.frame(1 / fps)
  const aside = [0.28, -0.96]
  me.wayRound = () => aside
  me.carEntryPose = { at: [1000, 200, 1000], yaw: 0, walking: 0, running: 0, pace: 0, stride: 0, enclosed: true, seatBlend: 0 }
  Object.assign(pose, { x: 97.2, y: 22.6, z: 101.4 })
  let eye = [pose.x, pose.y, pose.z]
  me.carEntryPose = null
  asks.length = 0
  const steps = []
  let seen = 0
  for (let i = 0; i < fps; i++) { me.frame(1 / fps); const now = [pose.x, pose.y, pose.z]; steps.push(Math.hypot(...now.map((v, a) => v - eye[a]))); eye = now; if (me.back > 0) seen++ }
  const walk = asks.find((a) => a.walk)?.walk, face = walk?.heading ?? 0
  const goes = walk && [Math.cos(face) * walk.go - Math.sin(face) * walk.side, Math.sin(face) * walk.go + Math.cos(face) * walk.side]
  // (It is wound up to: from standing it is slow in its first step, and the way is right from there on.)
  const pace = goes ? Math.hypot(...goes) : 0
  check(pace > 0.02 && Math.hypot(goes[0] / pace - aside[0], goes[1] / pace - aside[1]) < 0.01, `${view}, ${fps} fps: the run goes round the open door (${goes?.map((v) => v.toFixed(2))})`)
  check(Math.max(...steps) < 3.2 * 0.35, `${view}, ${fps} fps: the eye comes in by ${Math.max(...steps).toFixed(2)} m a frame at the most`)
  if (view === 'head') check(seen > 0 && me.back === 0 && steps.at(-1) < 1e-6, `${view}, ${fps} fps: and it ends in the head`)
}

// 7. Up again after a tumble down or up a hill (#1405), the eye goes on from where it was. Its eased height was the one from
// before the jump: 2 m up the street it began under the road, and was pushed into the head.
for (const climb of [-25, 25]) for (const fps of [30, 60]) {
  const COM = [2, 8, 1], pose = { x: 100, y: 22, z: 100, yaw: Math.PI / 2, pitch: -0.1 }
  let road = 200
  const me = person({ send() {}, wake() {}, own: false, kind: (x, y) => (y < road ? 1 : 0), input, hud, pose, folk: { from: [], draw() {}, drop() {} }, seed: 1 })
  me.walk(true)
  const made = createToldScratch().told
  made.figures.push({ id: 7, com: COM })
  me.heard({ figure: 7, bodies: 1 }, made)
  const stand = (x, y) => {
    const { told } = createToldScratch()
    told.moves.push({ id: 7, pos: [x, y + 11.1, 1000], rot: [0, 0, 0, 1] })
    told.live.push({ id: 7, speed: 0, feet: 1, touches: 0, go: 0, turn: 0, rise: 0, aloft: false, frame: [0, 0, 0, 1] })
    me.heard({ step: true, steps: 1, simDt: 1 / 60, poseHorizon: 0.1, bodies: 1 }, told)
  }
  stand(1000, 200)
  for (let i = 0; i < fps; i++) me.frame(1 / fps)
  me.tumble = { id: 1, mode: 3, pelvisPos: [1300, 207 + climb, 1000], feetPos: [1300, 200 + climb, 1000], yaw: 0, limbs: [] }
  road = 200 + climb
  stand(1300, road)
  Object.assign(pose, { x: 125, y: (road + 22) / 10, z: 100 })
  let eye = [pose.x, pose.y, pose.z]
  me.tumble = null
  const steps = []
  for (let i = 0; i < fps; i++) { me.frame(1 / fps); const now = [pose.x, pose.y, pose.z]; steps.push(Math.hypot(...now.map((v, a) => v - eye[a]))); eye = now }
  check(Math.max(...steps) < 0.6, `${climb > 0 ? 'up' : 'down'} a hill, ${fps} fps: the eye moves ${Math.max(...steps).toFixed(2)} m a frame at the most`)
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('getting-out: ok')
process.exit(0)
