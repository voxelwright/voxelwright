// The real SF wiring, seating, input modes and worker messages with a flat deck and no GPU.
import assert from 'node:assert/strict'
import test from 'node:test'
import { HELICOPTER_ID, helicopter } from '../places/sf/flight/craft.ts'
import { HELIPADS } from '../places/sf/flight/pads.ts'

globalThis.location = new URL('http://localhost/?bay=491.2_655.3')
const { living } = await import('../../../kits/vehicles/living/controller.ts')
const { createLivingWiring } = await import('../places/sf/main/living-wiring.ts')

const element = () => Object.assign(new EventTarget(), {
  style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  dataset: {}, firstChild: { data: '' }, children: [], setAttribute() {}, remove() {}, append() {},
  replaceChildren(...nodes) { this.children = nodes },
  querySelector: () => element(), querySelectorAll: () => Array.from({ length: 12 }, element),
})
globalThis.document = Object.assign(new EventTarget(), {
  documentElement: element(), head: element(), body: element(), createElement: element,
  getElementById: () => null, querySelector: () => null,
})
globalThis.window = globalThis
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const told = { edits: [], born: [], broke: [], moves: [], gone: [], live: [], struck: [], dust: [], bursts: [], figures: [], poses: [] }
const neutral = { id: 1, collective: 0, forward: 0, lateral: 0, yaw: 0 }

function harness(far = null) {
  const events = new EventTarget()
  globalThis.addEventListener = events.addEventListener.bind(events)
  const { x, y, z } = HELIPADS.waterfront
  const pose = { x: x / 10, y: (y + 17) / 10, z: (z + 18) / 10, yaw: 0, pitch: 0 }
  const me = { on: true, feet: { at: [x, y, z + 18] }, walk(on) { this.on = on } }
  const sent = [], modes = [], edits = [], keys = new Set(), moving = new Map(), buttons = element()
  const controls = {
    held: code => keys.has(code), stick: [0, 0], turn: () => [0, 0], live: name => modes.at(-1)?.name === name,
    push(mode) { modes.push(mode); return () => modes.splice(modes.indexOf(mode), 1) },
  }
  const core = {
    ground_at: () => 0, top_at: () => 14,
    world_kind: (i, h, j) => h === core.deck - 1 ? 14 : 0, deck: y,
    world_under(i, h, j, depth) {
      for (let k = h; k > h - depth; k--) if (core.world_kind(i, k, j)) return k + 1
      return -2147483648
    },
  }
  const { alive } = createLivingWiring({
    query: new URLSearchParams(), core, getInner: () => core, lay: edit => edits.push(edit),
    mover: { postMessage: ask => sent.push(ask) }, moving, controls, pose, living, far, getMade: () => ({ on() {} }),
    getMe: () => me, getStreetLife: () => null, getEars: () => null, getPillars: () => null,
    over: { panel: id => id === 'living' ? buttons : element(), card() {}, notice() {} },
    march: { rain: 0, day: 1 }, roadTracks: { lift() {} }, tireRubber: { lift() {} },
    wake() {}, setDriveLens() {}, worldPace: () => 1, stunts: () => ({}),
  })
  const frame = (dt = 1 / 60) => alive.frame(dt)
  function born() {
    const { low, size, rotorcraft } = sent.findLast(m => m.spawn).spawn
    const com = [41, 11, 9], pos = low.map((v, i) => v + com[i])
    moving.set(1, { pos, rot: [0, 0, 0, 1], cell: 1, born: { low, size, com }, destroy() {} })
    alive.heard({ spawned: 1 }, told)
    return rotorcraft
  }
  const pressF = () => assert.equal(modes.at(-1).key('KeyF', {}), true)
  function start() {
    frame()
    assert.equal(born(), true)
    frame()
    assert.equal(alive.near?.modelId, HELICOPTER_ID)
    pressF()
    assert.equal(alive.seat, 'driver')
    assert.equal(me.on, false)
  }
  function touch(act, type) {
    const button = buttons.children.find(b => b.dataset.act === act)
    assert.ok(button, act)
    button.dispatchEvent(Object.assign(new Event(type), { pointerId: 1 }))
  }
  return { alive, pose, me, core, sent, edits, keys, moving, controls, events, buttons, start, pressF, frame, born, touch,
    commands: () => sent.filter(m => m.drive || m.driveRotorcraft) }
}

test('Marina spawns one opt-in pilot seat, Fremont stays clear and both decks are marked', () => {
  const h = harness()
  h.start()
  assert.equal(h.alive.seats(h.alive.riding).length, 1)
  h.frame(2)
  const { x, y, z } = HELIPADS.downtown
  Object.assign(h.pose, { x: x / 10, z: z / 10 })
  h.core.deck = y
  h.frame(2)
  assert.equal(h.edits.length, 2)
  assert.equal(h.sent.filter(m => m.spawn).length, 1)
})

test('shared worlds leave local pads and aircraft disabled', () => {
  const h = harness({})
  h.frame()
  assert.equal(h.edits.length, 0)
  assert.equal(h.sent.length, 0)
})

test('reset releases an airborne pilot and permits a fresh pickup', () => {
  const h = harness()
  h.start()
  h.keys.add('KeyW')
  h.frame()
  h.moving.get(1).pos[1] += 80
  h.alive.forget()
  assert.equal(h.alive.riding, null)
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.frame()
  assert.equal(h.sent.filter(m => m.spawn).length, 2)
})

test('one atomic command per change, including yaw-only changes, refresh and release', () => {
  const h = harness()
  h.start()
  for (const code of ['KeyW', 'KeyD', 'Space', 'KeyJ']) h.keys.add(code)
  h.frame()
  h.keys.clear()
  for (const code of ['KeyS', 'KeyA', 'KeyC', 'KeyL']) h.keys.add(code)
  h.frame()
  h.keys.clear()
  h.frame()
  h.keys.add('KeyJ')
  h.frame()
  h.frame(0.26)
  h.keys.clear()
  h.frame()
  assert.deepEqual(h.commands(), [
    { id: 1, forward: 1, lateral: 1, collective: 1, yaw: -1 },
    { id: 1, forward: -1, lateral: -1, collective: -1, yaw: 1 },
    neutral, { ...neutral, yaw: -1 }, { ...neutral, yaw: -1 }, neutral,
  ].map(driveRotorcraft => ({ driveRotorcraft })))
})

test('touch pedals combine with the stick and collective, blur and blocked input release them', () => {
  const h = harness()
  h.start()
  h.controls.stick = [0.5, -0.75]
  h.touch('yaw-left', 'pointerdown')
  h.touch('up', 'pointerdown')
  h.frame()
  assert.deepEqual(h.commands().at(-1).driveRotorcraft, { id: 1, forward: 0.75, lateral: 0.5, collective: 1, yaw: -1 })
  h.events.dispatchEvent(new Event('blur'))
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.frame()
  assert.equal(h.commands().length, 2)
  h.controls.stick = [0, 0]
  h.events.dispatchEvent(new Event('focus'))
  h.frame()
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.touch('yaw-right', 'pointerdown')
  h.frame()
  assert.equal(h.commands().at(-1).driveRotorcraft.yaw, 1)
  h.touch('yaw-right', 'pointercancel')
  h.frame()
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.touch('down', 'pointerdown')
  h.touch('yaw-left', 'pointerdown')
  h.frame()
  h.controls.movementBlocked = true
  h.frame()
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.controls.movementBlocked = false
  h.frame()
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
})

test('only the pilot commands the craft, losing the seat sends neutral', () => {
  const h = harness()
  h.start()
  const craft = h.alive.riding
  h.keys.add('KeyL')
  h.frame()
  h.alive.mount(craft, { seat: 'front' })
  assert.equal(h.alive.driving, null)
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
  h.alive.drive(craft, 1, 1, 1)
  h.frame()
  assert.equal(h.commands().length, 2)
  assert.ok(!h.buttons.children.some(b => b.dataset.act?.startsWith('yaw')))
})

test('F refuses open air, a blocked step and missing support, then exits onto the clear side of the roof', () => {
  const h = harness()
  h.start()
  const { x, y, z } = HELIPADS.downtown
  h.core.deck = y
  const body = h.moving.get(1)
  body.pos = [x - 3, y + 60, z]
  h.pressF()
  assert.equal(h.frame(), true)
  assert.equal(h.alive.seat, 'driver')
  body.pos[1] = y + 11
  const deck = h.core.world_kind
  h.core.world_kind = (i, k, j) => j > z && k === y + 16 ? 14 : j < z && i === x + 1 ? 0 : deck(i, k, j)
  h.pressF()
  h.frame()
  assert.equal(h.alive.seat, 'driver')
  h.core.world_kind = (i, k, j) => j > z && k === y + 16 ? 14 : deck(i, k, j)
  h.keys.add('KeyL')
  h.frame()
  h.pressF()
  h.frame()
  assert.equal(h.alive.riding, null)
  assert.equal(h.me.on, true)
  assert.equal(h.pose.y, (y + 16.5) / 10)
  assert.ok(h.pose.z < z / 10)
  assert.deepEqual(h.commands().at(-1), { driveRotorcraft: neutral })
})

test('an ordinary flyer keeps legacy drive, yaw keys have no effect and airborne exit still works', async () => {
  const h = harness()
  h.pose.x = 0
  const ready = h.alive.spawn({ ...helicopter([0, 300, 0]), modelId: 'broom' })
  assert.equal(h.born(), undefined)
  h.alive.mount(await ready)
  h.keys.add('KeyA')
  h.keys.add('KeyJ')
  h.frame()
  assert.deepEqual(h.commands(), [{ drive: { id: 1, go: 0, turn: -1, rise: 0, roll: false, jump: false } }])
  h.pressF()
  h.frame()
  assert.equal(h.alive.riding, null)
  assert.equal(h.commands().at(-1).drive.turn, 0)
})
