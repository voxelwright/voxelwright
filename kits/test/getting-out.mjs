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
for (const fps of [30, 60]) {
  let body, fov = 0
  const sys = living({
    body: () => null, person: () => false, kind: () => 0, wake() {}, input, hud,
    send: (ask) => {
      if (!ask.spawn) return
      const { size, low } = ask.spawn, com = size.map((v) => v / 2)
      body = { pos: low.map((v, i) => v + com[i]), rot: [0, 0, 0, 1], cell: 1, destroy() {}, born: { low: [...low], com, size, faces: new Uint32Array(0) } }
      const { told } = createToldScratch()
      told.born.push({ id: 40, cells: 100, low, size, com, faces: new Uint32Array(0) })
      queueMicrotask(() => sys.heard({ spawned: 40 }, told))
    },
    piece: (id) => (id === 40 ? body : undefined),
    look: (kinds, size) => ({ born: { low: [0, 0, 0], com: [0, 0, 0], size, faces: new Uint32Array(0) }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} }),
    lens: (add) => { fov = add },
    ground: () => 0, made: () => [], pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
  })
  const thing = await sys.spawn(car([0, 0, 0]))
  sys.mount(thing)
  const ahead = sys.where(thing).front
  for (let i = 0; i < fps * 3; i++) { for (let k = 0; k < 3; k++) body.pos[k] += ahead[k] * 400 / fps; sys.frame(1 / fps) }
  const fast = fov
  const { told } = createToldScratch()
  told.broke.push(40)
  sys.heard({}, told)
  const steps = []
  for (let i = 0, was = fast; i < fps * 2; i++) { sys.frame(1 / fps); steps.push(Math.abs(was - fov)); was = fov }
  const worst = Math.max(...steps)
  check(sys.riding === null && fast > 5, `at 144 km/h the lens is ${fast.toFixed(1)} degrees wider, and the wreck sets the driver down`)
  check(worst < fast * 0.3 && fov === 0, `on foot it comes back by ${worst.toFixed(1)} degrees a frame at the most at ${fps} fps, to ${fov}`)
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

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('getting-out: ok')
process.exit(0)
