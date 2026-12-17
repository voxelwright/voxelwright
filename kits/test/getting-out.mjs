// Out of a car and onto one's feet with no cut the player did not ask for (#1924). A car wrecked at 144 km/h set its
// driver down with two: the speed zoom went in one frame, and the eye was drawn once from inside the new body's head,
// in the frame between the mover's making the body and its saying where that is.
//
//   node ../kits/test/getting-out.mjs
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
const driver = async () => {
  const is = { body: null, fov: 0, handed: null, key: () => {} }
  const pose = { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }
  const sys = living({
    body: () => null, person: () => false, kind: () => 0, wake() {}, hud,
    input: { ...input, push: (layer) => { if (layer.name === 'mounted') is.key = layer.key; return () => {} } },
    send: (ask) => {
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
  const thing = await sys.spawn(car([0, 0, 0]))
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

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('getting-out: ok')
process.exit(0)
