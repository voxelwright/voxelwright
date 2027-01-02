import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { ball, type Edit } from '../../../engine/page/edits.ts'
import type { EditHooks } from '../../../engine/page/paged-bricks.ts'
import type { Ask } from '../../../engine/page/worker-messages.ts'
import type { MoverBridgeDeps } from '../places/sf/main/physics-bridge.ts'
import { PlayerHealth } from '../../../kits/combat/player-health.ts'
import { bindUseButton, input } from '../../../engine/page/input.ts'
import { createAppHsm } from '../../../engine/runtime/app-hsm.ts'
import { createToldScratch, LIVE, read, readInto } from '../../../engine/page/told.ts'
import { homecoming } from '../../../engine/page/homecoming.ts'
import { localStrike, outOfHand, POWERED_STRIKE, strikeEnabled, type StrikePort } from '../places/sf/main/local-strike.ts'
import { SUSTAINED_MASS } from '../../../kits/combat/powered-strike.ts'
import { MAT } from '../../../engine/page/ray-hit.ts'
import { BUST_SECONDS, OUTCOME_HOLD_SECONDS, PoliceSystem } from '../src/police.ts'
import { course, START } from '../../../kits/test/motion/course.mjs'

test('only an explicit local solo SF opt-in offers the extra tool', () => {
  const on = new URLSearchParams('poweredStrike=1')
  assert.ok(strikeEnabled(on, 'sf', false, false))
  for (const flag of ['', 'poweredStrike=0', 'poweredStrike=true']) {
    assert.equal(strikeEnabled(new URLSearchParams(flag), 'sf', false, false), false)
  }
  assert.equal(strikeEnabled(on, undefined, false, false), false)
  assert.equal(strikeEnabled(on, 'sf', true, false), false)
  assert.equal(strikeEnabled(on, 'sf', false, true), false)
})

// Real press/release ownership, including the synthetic release when the
// tool wheel covers a mode. Only the DOM targets are stand-ins.
function controlsFor(t: TestContext) {
  const events = new EventTarget()
  const saved = { document: globalThis.document, addEventListener: globalThis.addEventListener }
  t.after(() => { Object.assign(globalThis, saved) })
  Object.assign(globalThis, {
    document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }),
    addEventListener: events.addEventListener.bind(events),
  })
  const controls = input(new EventTarget() as HTMLCanvasElement, { storage: null, hsm: createAppHsm({ host: null, attach: false }) })
  return { controls, events }
}

test('SF tap between replies and charge after the real walker sleeps', t => {
  const { controls, events } = controlsFor(t)
  const { me, core, put, step } = course({ fps: 60 })
  put([[-15, 0, 6, 15, 32, 10]], MAT.GLASS)
  const edits: unknown[] = []
  const tool = localStrike(controls, me, core, (...args) => edits.push(args), () => false)
  const walk = () => {
    step([])
    const { live } = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    tool.step(core.bodies_count() ? core.bodies_last_steps() / 120 : core.bodies_last_dt(), live)
  }
  for (let i = 0; i < 150; i++) walk()
  assert.equal(core.bodies_count(), 0)
  assert.ok(typeof controls.press === 'function')
  assert.equal(controls.press(true), false)
  tool.pick(true)
  controls.press(false)
  controls.use()
  walk()
  assert.deepEqual(edits, [], 'equipping while held must not start a strike')
  assert.ok(controls.live('fighting'), 'gamepad routes held triggers to this mode')
  assert.ok(controls.press(true))
  controls.press(false)
  assert.ok(tool.wantsStep(), 'an idle mover needs a tick')
  walk()
  assert.equal(tool.wantsStep(), false)
  controls.press(true)
  for (let i = 0; i < 36; i++) walk()
  assert.equal(tool.feedback(16)?.headline, 'Ready', 'even the sleeping walker charges on mover replies')
  assert.equal(edits.length, 1, 'still held')
  controls.press(false)
  walk()
  walk()
  assert.ok(me.feet)
  const [x, y] = me.feet.at
  const cell = [Math.floor(x), Math.floor(y + 11), START[1] - 7]
  assert.deepEqual(edits, [[cell, 1, false, POWERED_STRIKE], [cell, 5, false, POWERED_STRIKE]])
  assert.equal(core.world_kind(...cell), MAT.GLASS, 'only the bridge may edit')
  // The use button translates both a release and a cancelled touch into
  // press(false). The interrupted gesture must never reach the wall.
  const button = new EventTarget()
  bindUseButton(button as Element, controls)
  button.dispatchEvent(new Event('pointerdown'))
  walk()
  events.dispatchEvent(new Event('pointercancel')) // window capture
  button.dispatchEvent(new Event('pointercancel'))
  walk()
  assert.equal(edits.length, 2)
  button.dispatchEvent(new Event('pointerdown'))
  button.dispatchEvent(new Event('pointerup'))
  walk()
  assert.equal(edits.length, 3)
})

// An arrival by a shop or a bench, as local-ui.ts wires it: found reading their phone until they set off. The body, the
// arrival and the core are the real ones, and nothing here ever walks.
function arrivedAt(t: TestContext, kind: 'shop' | 'bench' | null = 'shop') {
  const { controls } = controlsFor(t)
  const { me, core, put, step } = course({ fps: 60 })
  put([[-15, 0, 6, 15, 32, 10]], MAT.GLASS)
  const at = { x: START[0], y: 513, z: START[1] }, watchers = new Set<() => void>(), phone = { open: false }
  const home = homecoming({
    place: null, car: null, realm: 'sf', inside: () => true, footing: () => at.y,
    spots: () => kind ? [{ ...at, yaw: 0, kind, name: 'Spot' }] : [],
    sit: on => { me.limbs = on ? { ...me.limbs, move: { n: 7110, name: 'sit' } } : { ...me.limbs, move: undefined } },
    phone: on => { me.phoneReading = on },
    moving: () => (me.feet?.speed ?? 0) > 3, watch: each => { watchers.add(each); return () => { watchers.delete(each) } },
  } as Parameters<typeof homecoming>[0])
  const edits: unknown[] = [], state = { blocked: false }
  const tool = localStrike(controls, me, core, (...args) => edits.push(args), () => state.blocked,
    () => { if (!phone.open) home.arrived.rise() })
  const wait = (frames: number) => {
    for (let i = 0; i < frames; i++) {
      step([])
      const { live } = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
      tool.step(core.bodies_count() ? core.bodies_last_steps() / 120 : core.bodies_last_dt(), live)
      for (const each of [...watchers]) each()
    }
  }
  wait(150)
  assert.equal(core.bodies_count(), 0, 'asleep where they were set down')
  home.arrival.spot!({ at: [at.x, at.y, at.z], yaw: 0 }, { within: () => true, feet: () => at.y, kind: () => 0 })
  home.arrival.landed!({ at: [at.x, at.y, at.z], yaw: 0 }, true)
  tool.pick(true)
  assert.ok(controls.press)
  return { me, core, tool, wait, edits, phone, state, home, press: controls.press }
}

for (const kind of ['shop', 'bench', null] as const) {
  test(`the first hold after an arrival ${kind ? `by a ${kind}` : 'in the street'} charges and strikes, without a step`, t => {
    const { me, tool, wait, edits, press } = arrivedAt(t, kind)
    assert.equal(me.phoneReading, kind !== null, 'as they are found')
    wait(30)
    press(true)
    assert.equal(tool.feedback(16)?.headline, 'Charging')
    assert.equal(me.phoneReading, false)
    assert.equal(me.limbs.move, undefined, 'up from the seat')
    wait(36)
    assert.equal(tool.feedback(16)?.headline, 'Ready')
    press(false)
    wait(2)
    assert.equal(tool.feedback(16)?.detail, 'Contact')
    assert.equal(edits.length, 1)
  })
}

test('a phone the player opened still refuses the strike', t => {
  const { me, tool, wait, edits, phone, press } = arrivedAt(t)
  phone.open = true
  press(true)
  wait(36)
  press(false)
  wait(12)
  assert.equal(tool.feedback(16), null)
  assert.ok(me.phoneReading)
  assert.deepEqual(edits, [])
})

test('choosing the tool, or a press that may not strike, leaves an arrival as it was', t => {
  const { me, tool, wait, edits, state, press } = arrivedAt(t, 'bench')
  state.blocked = true // riding, a menu, paused
  press(true)
  wait(36)
  press(false)
  wait(12)
  assert.ok(me.phoneReading && me.limbs.move)
  assert.equal(tool.feedback(16), null)
  assert.deepEqual(edits, [])
})

// Respawn, fast travel and a way out of a car put the body there and reset the tool (physics-bridge.ts). The
// placed body wakes, so its own first answer says whether it stands.
test('put somewhere, they can strike once it stands there, and not before', t => {
  for (const high of [0, 30]) {
    const { me, core, tool, wait, edits, press } = arrivedAt(t, null)
    const put = () => { assert.equal(core.living_place(me.id, START[0], me.feet!.at[1] + 8 + high, START[1], 0, 0, 0, 1), 1); tool.reset() }
    put()
    if (!high) wait(1)
    press(true)
    wait(36)
    assert.equal(tool.feedback(16)?.headline, high ? undefined : 'Ready', `${high} cells up`)
    press(false)
    wait(12)
    assert.equal(edits.length, high ? 0 : 1)
  }
})

test('without footing nobody strikes on arrival, and no answer about the body is no footing', t => {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const state: Record<string, unknown> = {}
  const player = new Proxy(me, { get: (o, k) => k in state ? state[k as string] : Reflect.get(o, k) })
  const edits: unknown[] = []
  let riding = false
  const tool = localStrike(controls, player, { world_stops: () => 1, world_kind: () => MAT.GLASS },
    (...args) => edits.push(args), () => riding, () => { me.phoneReading = false })
  tool.pick(true)
  assert.ok(controls.press)
  const stands = { id: me.id, speed: 0, feet: 1, aloft: false }
  const cases: [string, Record<string, unknown>, (typeof stands)[], boolean?][] = [
    ['asleep, never heard of since it was put there', {}, []],
    ['only others heard of', {}, [{ ...stands, id: me.id + 1 }]],
    ['falling, or over a hole', {}, [{ ...stands, feet: 0 }]],
    ['in the air by the page', { aloft: true }, [{ ...stands, feet: 0 }]],
    ['flying', { aloft: true }, [{ ...stands, aloft: true }]],
    ['under a canopy', { canopy: true }, [{ ...stands, aloft: true }]],
    ['with the jetpack lit', { jet: { on: true } }, [stands]],
    ['in the water', { swim: { wet: true } }, [stands]],
    ['climbing or hanging', { doings: { ...me.doings, vaulting: true } }, [stands]],
    ['getting out of a car', { carEntryPose: {} }, [stands]],
    ['riding', {}, [stands], true],
  ]
  for (const [name, is, rows, rides = false] of cases) {
    tool.reset()
    Object.assign(state, is)
    me.phoneReading = true
    riding = rides
    controls.press(true)
    for (let i = 0; i < 40; i++) tool.step(1 / 60, rows)
    assert.equal(tool.feedback(16), null, name)
    controls.press(false)
    for (let i = 0; i < 12; i++) tool.step(1 / 60, rows)
    assert.deepEqual(edits, [], name)
    for (const k of Object.keys(state)) delete state[k]
  }
  riding = false
  tool.reset()
  me.phoneReading = true
  tool.step(1 / 60, [stands])
  controls.press(true)
  for (let i = 0; i < 40; i++) tool.step(1 / 60, [stands])
  assert.equal(tool.feedback(16)?.headline, 'Ready', 'the same press with footing')
})

test('the strike readout follows held solver steps through the exact full-power threshold', t => {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const radii: (number | undefined)[] = []
  const tool = localStrike(controls, me, {
    world_stops: () => 1, world_kind: () => MAT.GLASS,
  }, (_at, radius) => radii.push(radius), () => false)
  const reply = (dt = 1 / 120) => tool.step(dt, [{ id: me.id, feet: 1, speed: 0, aloft: false }])
  assert.ok(controls.press)
  assert.equal(tool.feedback(16), null, 'ordinary tools have no strike readout')
  tool.pick(true)
  assert.equal(tool.feedback(16), null, 'idle')
  controls.press(true)
  reply(0.1) // down sample only
  assert.equal(tool.feedback(16)?.fill, 0)
  for (let i = 0; i < 30; i++) reply()
  assert.equal(tool.feedback(16)?.fill, 0.5)
  reply(0)
  assert.equal(tool.feedback(5000)?.fill, 0.5, 'paused HUD frames and zero-step replies add no charge')
  for (let i = 0; i < 29; i++) reply()
  assert.equal(tool.feedback(16)?.detail, '98%')
  reply(1 / 120 - 0.001)
  assert.equal(tool.feedback(16)?.detail, '99%', 'rounding must not announce full charge early')
  assert.equal(tool.feedback(16)?.headline, 'Charging')
  reply(0.001)
  const ready = tool.feedback(16)
  assert.equal(ready?.fill, 1)
  assert.equal(ready?.headline, 'Ready')
  assert.equal(ready?.detail, 'Release')
  reply(0.1)
  assert.equal(tool.feedback(5000)?.fill, 1)
  assert.deepEqual(radii, [])
  controls.press(false)
  assert.equal(tool.feedback(16)?.detail, 'Released')
  reply()
  assert.deepEqual(radii, [5])
  assert.equal(tool.feedback(16)?.detail, 'Contact')
  assert.equal(tool.feedback(1000), null)
})

test('only a completed swing reports a miss and no feedback leaks into another attempt or tool', t => {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const tool = localStrike(controls, me, {
    world_stops: () => 0, world_kind: () => 0,
  }, () => assert.fail('nothing in reach'), () => false)
  const reply = (dt: number) => tool.step(dt, [{ id: me.id, feet: 1, speed: 0, aloft: false }])
  const press = controls.press
  assert.ok(press)
  tool.pick(true)
  const miss = () => {
    press(true)
    press(false)
    reply(0.01)
    reply(0.1)
    reply(0.059)
    assert.equal(tool.feedback(1000)?.detail, 'Released', 'the last millisecond can still connect')
    reply(0.001)
    assert.equal(tool.wantsStep(), false, 'no extra mover work for the readout')
    assert.equal(tool.feedback(1000)?.detail, 'Missed', 'even after a slow frame the result gets shown')
  }
  miss()
  assert.equal(tool.feedback(400)?.detail, 'Missed')
  assert.equal(tool.feedback(600), null)
  miss()
  tool.reset()
  assert.equal(tool.feedback(16), null, 'reset clears a result even with the same tool equipped')
  press(true)
  reply(0.01)
  reply(0.11)
  assert.equal(tool.feedback(16), null, 'a cancelled swing has no contact result')
  press(false)
  miss()
  press(true)
  assert.equal(tool.feedback(16)?.fill, 0, 'the next press replaces the result immediately')
  tool.cancel()
  press(false)
  assert.equal(tool.feedback(16), null)
  miss()
  tool.pick(false)
  assert.equal(tool.feedback(16), null)
  tool.pick(true)
  assert.equal(tool.feedback(16), null)
  miss()
  const close = controls.push({ name: 'choosing', solid: true })
  assert.equal(tool.feedback(16), null)
  close()
  assert.equal(tool.feedback(16), null, 'closing the wheel cannot restore a stale miss')
  miss()
  Object.defineProperty(me, 'id', { value: me.id + 1 })
  assert.equal(tool.feedback(16), null, 'a new body cannot inherit the result')
})

test('one HUD strip updates in place and leaves ordinary notices alone on a tool switch', async t => {
  const { strikeHud } = await import('../places/sf/main/local-strike.ts')
  const { controls } = controlsFor(t)
  const { me, core } = course({ fps: 60 })
  const tool = localStrike(controls, me, core, () => {}, () => false)
  const ordinary = { textContent: 'Existing notice' }
  const stack = new Set<object>([ordinary])
  const notices = {
    style: { top: '96px' },
    get childElementCount() { return stack.size },
    append(node: object) { stack.add(node); Object.assign(node, { parentNode: notices }) },
  }
  const title = { textContent: '' }, detail = { textContent: '', ariaHidden: null as string | null }
  const style = new Map<string, string>(), attrs = new Map<string, string>()
  const strip = {
    dataset: {} as DOMStringMap,
    style: { getPropertyValue: style.get.bind(style), setProperty: style.set.bind(style) },
    getAttribute: attrs.get.bind(attrs), setAttribute: attrs.set.bind(attrs),
    querySelector: (sel: string) => sel === '.vx-event-banner-title' ? title : detail,
    remove() { stack.delete(this); Object.assign(this, { parentNode: null }) },
  }
  Object.assign(document, { createElement: () => strip })
  const frame = strikeHud(notices as unknown as HTMLElement, tool)
  // Opted in, its casing is drawn in the world's picture (hw-ui/dom.ts), which is shown later than the page: the words went and it stayed, empty.
  assert.equal(strip.dataset.vxSurface, 'hardware')
  assert.equal('vxGpuReady' in strip.dataset, false, 'casing and words are one element, and go together')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.ok(controls.press)
  frame(16)
  assert.deepEqual([...stack], [ordinary])
  tool.pick(true)
  controls.press(true)
  const reply = () => tool.step(1 / 60, [{ id: me.id, feet: 1, speed: 0, aloft: false }])
  reply()
  for (let i = 0; i < 15; i++) reply()
  frame(16)
  assert.deepEqual([...stack], [ordinary, strip])
  assert.equal(style.get('--vx-banner-fill'), '0.5')
  assert.equal(detail.ariaHidden, 'true')
  for (let i = 0; i < 15; i++) reply()
  frame(16)
  assert.equal(title.textContent, 'Ready', '30 × 1/60 is just below 0.5 in floating point')
  assert.equal(detail.textContent, 'Release')
  assert.equal(detail.ariaHidden, null)
  assert.equal(style.get('--vx-banner-fill'), '1')
  controls.press(false)
  for (let i = 0; i < 11; i++) reply()
  frame(16)
  assert.equal(detail.textContent, 'Missed')
  assert.equal('fill' in strip.dataset, false)
  tool.pick(false)
  frame(16)
  assert.deepEqual([...stack], [ordinary])
  assert.equal(notices.style.top, '96px', 'an ordinary notice still needs the space')
  tool.pick(true)
  controls.press(true)
  frame(16)
  t.mock.timers.tick(5000)
  frame(16)
  assert.deepEqual([...stack], [ordinary, strip])
  assert.equal(detail.textContent, '0%')
  stack.delete(ordinary)
  tool.pick(false)
  frame(16)
  assert.equal(notices.style.top, '', 'an empty stack releases the space for a closed card')
})

test('SF uses the matching live speed and current feet, cancellation survives re-equipping', async t => {
  const { controls, events } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const feet = { at: [0, 0, 11], yaw: 0, speed: 0 }
  const player = Object.create(me, { feet: { value: feet }, aloft: { value: false } })
  const edits: unknown[] = []
  let blocked = false
  const tool = localStrike(controls, player, {
    world_stops: (_x, _y, z) => Number(z === 0), world_kind: () => MAT.GLASS,
  }, (...args) => edits.push(args), () => blocked)
  const live = { id: me.id, speed: 70, feet: 1, aloft: false }
  const reply = (dt = 1 / 60) => tool.step(dt, [{ ...live, id: me.id + 1, speed: 0 }, live])
  controls.hold('KeyW', true)
  controls.hold('ShiftLeft', true)
  tool.pick(true)
  assert.ok(typeof controls.press === 'function')
  controls.press(true)
  controls.press(false)
  reply(0)
  reply()
  assert.equal(edits.length, 0)
  feet.at = [2, 1, 7]
  reply()
  assert.deepEqual(edits, [[[2, 12, 0], 5, false, POWERED_STRIKE]])
  for (const stop of ['switch', 'air', 'blocked', 'reset', 'blur', 'gamepaddisconnected', 'wheel']) {
    controls.press(true)
    for (let i = 0; i < 6; i++) reply(0.1)
    assert.equal(tool.feedback(16)?.detail, 'Running', stop)
    if (stop === 'switch') { tool.pick(false); tool.pick(true); assert.ok(controls.held('KeyW') && controls.held('ShiftLeft')) }
    if (stop === 'air') { live.feet = 0; reply(); live.feet = 1 }
    if (stop === 'blocked') {
      blocked = true
      assert.equal(tool.feedback(16), null, 'hide immediately even before the next mover reply')
      reply()
      blocked = false
    }
    if (stop === 'reset') tool.reset()
    if (stop === 'blur' || stop === 'gamepaddisconnected') events.dispatchEvent(new Event(stop))
    if (stop === 'wheel') { const close = controls.push({ name: 'choosing', solid: true }); await Promise.resolve(); close() }
    reply()
    controls.press(false)
    reply()
    assert.equal(edits.length, 1, stop)
    assert.equal(tool.feedback(16), null, stop)
  }
  feet.at = [2, 1, 14]
  controls.press(true)
  controls.press(false)
  reply()
  assert.ok(tool.wantsStep(), 'swing still open')
  tool.pick(false)
  tool.pick(true)
  feet.at = [2, 1, 7]
  reply()
  assert.equal(edits.length, 1, 'a cancelled swing cannot hit on return')
  assert.equal(tool.feedback(16), null)
  feet.speed = 70
  live.speed = 0
  controls.press(true)
  controls.press(false)
  reply()
  assert.deepEqual(edits, [[[2, 12, 0], 5, false, POWERED_STRIKE], [[2, 12, 0], 1, false, POWERED_STRIKE]])
})

// Keep the real SF bridge, tool, and health rules. Hold world replies so
// two indistinguishable craters can be in flight at the same time.
for (const path of ['immediate', 'paged', 'paged timeout']) for (const radius of [1, 5]) {
  test(`SF impact source, ${path}, radius ${radius}`, async t => {
    const { createMoverBridge } = await import('../places/sf/main/physics-bridge.ts')
    const { controls } = controlsFor(t)
    const { me, core, put, step } = course({ fps: 60 })
    const pane = () => put([[-15, 0, 6, 15, 32, 10]], MAT.GLASS)
    pane()
    step([])
    assert.ok(me.feet)
    const [x, y, z] = me.feet.at
    const cell: [number, number, number] = [Math.floor(x), Math.floor(y + 11), START[1] - 7]
    const noop = () => {}
    const health = new PlayerHealth(noop, () => false)
    const blasts: Ask[] = [], pending: EditHooks[] = [], shocks: MoverBridgeDeps['shocks'] = []
    const impacts: number[] = [], sounds: number[] = [], fireballs: number[] = []
    const saved = globalThis.Worker
    t.after(() => { globalThis.Worker = saved })
    Object.assign(globalThis, { Worker: class extends EventTarget {
      postMessage(ask: Ask) { if (ask.blast) blasts.push(ask) }
      terminate() {}
    } })
    const paged = path !== 'immediate'
    const bridge = await createMoverBridge({
      query: new URLSearchParams(), moverBudget: { tier: 0 }, getPodiumActive: () => false,
      core, getInner: () => core, getMe: () => me, getResetInProgress: () => false,
      getTelemetry: () => null, getRubble: () => null, createToldScratch, ball, shots: noop,
      world: {
        paged: paged ? { farSeeded: true } : undefined,
        edit(_edit: Edit, hooks?: EditHooks) { if (hooks) pending.push(hooks) },
      },
      spoiled: [], markGiEditPending: noop, trackLampEdit: noop, staff: { changed: noop },
      farModel: { edited: noop }, stuff: new Float32Array(128), colours: new Float32Array(1024),
      shocks, folkClock: { now: () => 0 },
      smoke: { blastRegion: noop, blast: (_at: unknown, r: number) => fireballs.push(r) },
      getEars: () => ({ blast: (_at: unknown, r: number) => sounds.push(r) }),
      blasted: (_at: unknown, r: number) => impacts.push(r),
      onBlast(at: readonly number[], r: number) {
        const distance = Math.hypot(x - at[0], y + 9 - at[1], z - at[2])
        health.damage({ kind: 'explosion', radius: r, distance }, { x, z })
      },
    } as unknown as MoverBridgeDeps)
    t.after(() => bridge.moverWorker?.terminate())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const tool = localStrike(controls, me, core, bridge.strike, () => false)
    tool.pick(true)
    assert.ok(controls.press)
    const reply = () => tool.step(1 / 60, [{ id: me.id, feet: 1, speed: 0, aloft: false }])
    controls.press(true)
    if (radius === 5) for (let i = 0; i < 36; i++) reply()
    controls.press(false)
    reply()
    tool.pick(false)
    if (!paged) {
      assert.equal(health.health, 100, 'powered contact')
      assert.deepEqual(fireballs, [])
      assert.equal(core.world_kind(...cell), 0, 'contact still cuts the pane')
      pane()
    }
    bridge.strike(cell, radius, false)
    const accept = (index: number) => pending[index].receive({
      intent: index + 1, rooms: [], far: [], impact: { kind: MAT.GLASS, leaves: 0, ground: 0 },
    })
    if (paged) {
      assert.equal(pending.length, 2)
      assert.equal(blasts.length, 0)
      assert.equal(health.health, 100)
      await Promise.resolve()
      if (path === 'paged timeout') {
        accept(1) // The ordinary blast lands while the strike is still pending.
        const afterBlast = health.health
        t.mock.timers.tick(101)
        assert.equal(impacts.length, 2, 'the late strike is visible before acceptance')
        assert.equal(health.health, afterBlast)
        accept(0)
        assert.equal(health.health, afterBlast)
      } else {
        accept(0)
        assert.equal(health.health, 100, 'powered contact')
        assert.deepEqual(fireballs, [])
        accept(1)
      }
    }
    assert.ok(health.health < 100, 'the ordinary blast still costs HP')
    assert.deepEqual(fireballs, radius === 5 ? [5] : [], 'only the ordinary blast can make a fireball')
    assert.deepEqual(impacts, [radius, radius])
    assert.deepEqual(sounds, impacts)
    assert.deepEqual(shocks.map(s => s.radius), impacts)
    assert.equal(blasts.length, 2)
    assert.deepEqual(blasts[0], blasts[1])
    assert.deepEqual(blasts[0].blast, cell)
    assert.equal(blasts[0].radius, radius)
    assert.equal(blasts[0].spark, false)
  })
}

// What goes out with each mover step. Everything that ends a sustained run must
// end it here at once, before the mover has answered again.
test('only the switch asks for walls that tear, and for as long as the strength lasts', t => {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const player = Object.create(me, { feet: { value: { at: [0, 0, 60], yaw: 0, speed: 70 } }, aloft: { value: false } })
  const core = { world_stops: (_x: number, y: number, z: number) => Number(z === 0 || y < 0), world_kind: () => MAT.PLASTER }
  for (const rupture of [undefined, false, true]) {
    const tool = localStrike(controls, player, core, () => {}, () => false, undefined, rupture)
    tool.pick(true)
    controls.press!(true)
    for (let i = 0; i < 32; i++) tool.step(1 / 60, [{ id: me.id, speed: 70, feet: 1, aloft: false }])
    assert.deepEqual(tool.smash(), { id: me.id, mass: SUSTAINED_MASS, ...(rupture ? { rupture: true } : {}) })
    controls.press!(false)
    assert.equal(tool.smash(), null)
    tool.pick(false)
  }
})

test('a sustained run is told step by step and every exit takes it away', t => {
  const { controls, events } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const feet = { at: [0, 0, 60], yaw: 0, speed: 70 }
  const state = { aloft: false, thrown: 0, on: true, isDown: false, carEntryPose: null as unknown }
  const player = Object.create(me, {
    feet: { value: feet }, aloft: { get: () => state.aloft }, thrown: { get: () => state.thrown }, on: { get: () => state.on },
    isDown: { get: () => state.isDown }, carEntryPose: { get: () => state.carEntryPose },
  })
  let blocked = false
  const edits: unknown[] = []
  const tool = localStrike(controls, player, {
    world_stops: (_x, y, z) => Number(z === 0 || y < 0), world_kind: () => MAT.PLASTER,
  }, (...args) => edits.push(args), () => blocked)
  const live = { id: me.id, speed: 70, feet: 1, aloft: false }
  const air = (on: boolean) => { state.aloft = on; live.feet = on ? 0 : 1 }
  const reply = (smashed?: number) => tool.step(1 / 60, [live], smashed)
  assert.equal(tool.smash(), null, 'tool not held')
  tool.pick(true)
  assert.ok(controls.press)
  const press = controls.press
  const run = () => {
    press(true)
    reply()
    for (let i = 0; i < 29; i++) { reply(); assert.equal(tool.smash(), null, 'still charging') }
    reply(); reply()
    assert.deepEqual(tool.smash(), { id: me.id, mass: SUSTAINED_MASS })
  }
  // Each exit, then how the world is put right again.
  const exits: [string, () => void, () => void][] = [
    ['release', () => press(false), () => {}],
    ['cancel, as for death and time stopped', () => tool.cancel(), () => {}],
    ['reset, as for vanish, fast travel and a lost mover', () => tool.reset(), () => {}],
    ['tool change', () => tool.pick(false), () => tool.pick(true)],
    ['too long without footing', () => { air(true); for (let i = 0; i < 10; i++) reply() }, () => air(false)],
    ['a jump or a blow, before it shows', () => { state.thrown++ }, () => {}],
    ['a jump or a blow in the air', () => { air(true); reply(); state.thrown++ }, () => air(false)],
    ['flying', () => { air(true); live.aloft = true; reply() }, () => { air(false); live.aloft = false }],
    ['down', () => { state.isDown = true }, () => { state.isDown = false }],
    ['into a car', () => { state.carEntryPose = {} }, () => { state.carEntryPose = null }],
    ['no longer a walker', () => { state.on = false }, () => { state.on = true }],
    ['pause, a menu or riding', () => { blocked = true }, () => { blocked = false }],
    ['blur', () => events.dispatchEvent(new Event('blur')), () => {}],
  ]
  for (const [name, leave, back] of exits) {
    run()
    leave()
    assert.equal(tool.smash(), null, name)
    back()
    assert.equal(tool.smash(), null, `${name}, over`)
    reply()
    assert.equal(tool.smash(), null, `${name}, needs a fresh press`)
    press(false)
    for (let i = 0; i < 12; i++) reply()
  }
  assert.deepEqual(edits, [])
  // A step down: nothing is sent in the air, and the same hold goes on after it.
  run()
  air(true)
  assert.equal(tool.smash(), null, 'known before the strike is told')
  for (let i = 0; i < 6; i++) { reply(); assert.equal(tool.smash(), null) }
  air(false)
  reply()
  assert.ok(tool.smash())
  press(false)
  for (let i = 0; i < 12; i++) reply()
  // Below a run a full charge is the standing one.
  live.speed = 40
  press(true)
  for (let i = 0; i < 40; i++) { reply(); assert.equal(tool.smash(), null) }
  live.speed = 70
  reply()
  assert.ok(tool.smash())
  // Through a wall: let go, and there is no second strike to see or to feel.
  feet.at = [0, 0, 6]
  reply(0)
  live.speed = 45
  reply(1)
  press(false)
  reply()
  assert.equal(tool.wantsStep(), false)
  assert.equal(tool.feedback(16), null)
  assert.deepEqual(edits, [])
})

// A runner beside a wall, whose hands and place may be taken by the game. `outOfHand` is the one the page uses, with the
// real police and the real health behind it.
function takenRunner(t: TestContext) {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const body = { aloft: false, isDown: false, carEntryPose: null as unknown, phone: false, climbing: false }
  const feet = { at: [0, 0, 5], yaw: 0, speed: 70 }
  const player = Object.create(me, {
    feet: { value: feet }, aloft: { get: () => body.aloft }, isDown: { get: () => body.isDown },
    carEntryPose: { get: () => body.carEntryPose },
    doings: { get: () => ({ ...me.doings, phone: body.phone, vaulting: body.climbing }) },
  })
  let police: PoliceSystem | null = null
  const health = new PlayerHealth(() => {}, () => police?.phase === 'busted')
  police = new PoliceSystem({
    groundAt: () => 0, hasLos: () => true, spawnCruiser: () => ({ id: 1, x: 80, y: 0, z: 0, heading: 0 }),
    whereCruiser: (_id, out) => { out.set([80, 0, 0, 0, 0]); return true }, guideCruiser() {}, setCruiserSiren() {}, removeCruiser() {},
  }, health, 1337)
  const game = { recovering: false, visiting: 0, page: false }
  const gone = outOfHand({ health: () => health.health, police: () => police, recovering: () => game.recovering, visiting: () => game.visiting })
  const edits: unknown[] = []
  const tool = localStrike(controls, player, {
    world_stops: (_x, y, z) => Number(z === 0 || y < 0), world_kind: () => MAT.PLASTER,
  }, (...args) => edits.push(args), () => game.page || gone())
  tool.pick(true)
  assert.ok(controls.press)
  const reply = (times = 1) => { for (let i = 0; i < times; i++) tool.step(1 / 60, [{ id: me.id, speed: feet.speed, feet: 1, aloft: false }], 0) }
  return { controls, press: controls.press, tool, reply, edits, feet, body, game, health, police }
}

test('an arrest ends the hold at once, and no strike begins till it is over', t => {
  const { press, tool, reply, edits, police, feet } = takenRunner(t)
  const suspect = { x: 0, y: 0, z: 0, yaw: 0, speed: 0, driving: false, vehicleKey: null, indoors: false }
  const world = () => { police.step(1 / 60, suspect); reply() }
  press(true)
  reply(40)
  assert.ok(tool.smash())
  police.setWantedLevel(1, [0, 0, 0])
  feet.speed = 0
  for (let i = 0; i < 60 * (BUST_SECONDS + 20) && police.phase !== 'busted'; i++) {
    assert.ok(tool.smash(), 'chased and cornered, they still hold it')
    world()
  }
  assert.equal(police.phase, 'busted')
  assert.equal(tool.smash(), null, 'the step after the arrest is told of no strength')
  assert.equal(tool.feedback(16), null)
  // They may still run under the banner. Neither the old hold nor a new press is worth anything.
  feet.speed = 70
  press(false)
  world()
  for (let i = 1; i < 60 * (OUTCOME_HOLD_SECONDS - 0.2); i++) {
    if (i % 50 === 1) press(true)
    if (i % 50 === 45) press(false)
    world()
    assert.equal(police.phase, 'busted')
    assert.equal(tool.smash(), null)
    assert.equal(tool.wantsStep(), false)
  }
  press(true)
  for (let i = 0; i < 60; i++) world()
  assert.equal(police.phase, 'clear')
  assert.equal(tool.smash(), null, 'a button held through it needs a fresh press')
  press(false)
  reply(12)
  assert.deepEqual(edits, [])
  press(true)
  reply(40)
  assert.ok(tool.smash(), 'and then it is theirs again')
})

// A garage is pushed and popped within one turn of the page. The press under it came up by being covered, which is no
// letting go: it fired the blast of a full charge in the next step.
for (const sustained of [true, false]) test(`a scene that comes and goes within one turn fires nothing, ${sustained ? 'from a held run' : 'from a charge'}`, t => {
  const { controls, press, tool, reply, edits } = takenRunner(t)
  press(true)
  reply(sustained ? 40 : 20)
  assert.equal(!!tool.smash(), sustained)
  controls.push({ name: 'garage', solid: true, text: true, still: true, neutralMovement: true })()
  assert.equal(tool.smash(), null)
  reply(12)
  press(false)
  reply(12)
  assert.deepEqual(edits, [])
  press(true)
  reply(40)
  assert.ok(tool.smash(), 'a fresh press works')
  press(false)
  reply(12)
  assert.equal(edits.length, 1, 'and letting that go strikes')
})

// Everything in the game that takes the controls or the body from the player, by how it does so (the table in
// powered-strike.md). `take` may lie over the strike's mode, neutralise movement, or only be known to the page.
test('whatever takes the player away ends the hold, fires nothing, and lets no strike begin', t => {
  const { controls, press, tool, reply, edits, body, game, health, police } = takenRunner(t)
  const mode = (name: string, more: object) => () => controls.push({ name, ...more })
  const set = <T extends object, K extends keyof T>(on: T, key: K, value: T[K]) => () => { const was = on[key]; on[key] = value; return () => { on[key] = was } }
  const states: [string, () => () => void][] = [
    ['dead', () => { assert.ok(health.damage({ kind: 'police', amount: 1000 }, { x: 0, z: 0 })); return () => health.restore() }],
    ['under arrest', () => {
      police.setWantedLevel(1, [0, 0, 0])
      assert.ok(police.surrender({ x: 0, z: 0 }))
      return () => police.reset()
    }],
    ['being put somewhere after it', set(game, 'recovering', true)],
    ['on a trip', set(game, 'visiting', 1)],
    ['knocked down', set(body, 'isDown', true)],
    ['being put in a car', set(body, 'carEntryPose', {})],
    ['climbing', set(body, 'climbing', true)],
    ['reading a phone', set(body, 'phone', true)],
    ['a reset, a pause, a menu or the podium', set(game, 'page', true)],
    ['a scene of the way in, a garage or a store', mode('intro-cut', { solid: true, still: true, neutralMovement: true })],
    ['lying knocked out', mode('knocked-out', { neutralMovement: true })],
    ['driving', mode('mounted', { solid: true })],
    ['the map or the tool wheel', mode('choosing', { solid: true, every: true })],
  ]
  for (const [name, take] of states) {
    press(true)
    reply(40)
    assert.ok(tool.smash(), `${name}: held before it`)
    const back = take()
    assert.equal(tool.smash(), null, name)
    press(false)
    reply(12)
    press(true)
    reply(40)
    assert.equal(tool.smash(), null, `${name}: no new strike`)
    press(false)
    reply(12)
    back()
    reply(12)
    assert.deepEqual(edits, [], name)
  }
})

test('the page counts a jump and a hard blow, and not a nudge', () => {
  const { me, step } = course({ fps: 60 }), other = course({ fps: 60 }).me
  for (let i = 0; i < 30; i++) step([])
  const counts = (act: () => void, who = me) => { const before = who.thrown; act(); return who.thrown - before }
  assert.equal(counts(() => me.push([10, 0, 0])), 0, 'a nudge')
  assert.equal(counts(() => me.push([30, 0, 0])), 1, 'a blow')
  for (let i = 0; i < 60; i++) step([])
  assert.equal(counts(() => other.flinch([1, 0, 0]), other), 1, 'struck where they stand')
  assert.equal(counts(() => { for (let i = 0; i < 60; i++) step(i < 30 ? ['Space'] : []) }), 1, 'one jump, however long Space is held')
})

// The strip must not ask for what letting go would not do.
const states: [string, { speed: number; z: number; then?: 'wall' | 'step'; counts?: boolean }, string, string | null, number][] = [
  // state, scene, strip while held, strip after letting go, blasts
  ['charged standing', { speed: 0, z: 6 }, 'Ready Release', 'Strike Contact', 1],
  ['charged below the speed of a run', { speed: 54, z: 6 }, 'Ready Release', 'Strike Contact', 1],
  ['sustained, a wall in reach', { speed: 70, z: 6 }, 'Strike Running', 'Strike Contact', 1],
  ['sustained, nothing in reach', { speed: 70, z: 60 }, 'Strike Running', 'Strike Missed', 0],
  ['sustained, through a wall', { speed: 70, z: 6, then: 'wall', counts: true }, 'Strike Running', null, 0],
  ['the same on a core that does not count', { speed: 70, z: 6, then: 'wall' }, 'Strike Running', 'Strike Contact', 1],
  ['sustained, on a step down', { speed: 70, z: 6, then: 'step' }, 'Strike Running', null, 0],
]
for (const [name, scene, held, after, blasts] of states) test(`the strip and letting go agree: ${name}`, t => {
  const { controls } = controlsFor(t)
  const { me } = course({ fps: 60 })
  let aloft = false
  const player = Object.create(me, { feet: { value: { at: [0, 0, scene.z], yaw: 0, speed: 0 } }, aloft: { get: () => aloft } })
  const edits: unknown[] = []
  const tool = localStrike(controls, player, {
    world_stops: (_x, y, z) => Number(z === 0 || y < 0), world_kind: () => MAT.PLASTER,
  }, (...args) => edits.push(args), () => false)
  const live = { id: me.id, speed: scene.speed, feet: 1, aloft: false }
  const strip = () => { const view = tool.feedback(16); return view && `${view.headline} ${view.detail}` }
  const reply = (smashed?: number) => tool.step(1 / 60, [live], smashed)
  tool.pick(true)
  assert.ok(controls.press)
  controls.press(true)
  for (let i = 0; i < 31; i++) reply()
  assert.equal(strip(), held)
  const view = tool.feedback(16)
  if (scene.then === 'wall') for (const speed of [50, 12, 30, 70]) {
    live.speed = speed
    reply(scene.counts ? Number(speed === 50) : undefined)
    assert.equal(tool.feedback(16), view, 'the same words, not set again, while a wall slows them')
  }
  if (scene.then === 'step') {
    aloft = true
    live.feet = 0
    reply()
    assert.equal(tool.feedback(16), view)
  }
  controls.press(false)
  assert.equal(strip(), held === 'Ready Release' ? 'Strike Released' : held, 'till the mover answers')
  aloft = false
  live.feet = 1
  const seen = new Set<string | null>()
  for (let i = 0; i < 11; i++) { reply(scene.counts ? 0 : undefined); seen.add(strip()) }
  assert.equal(strip(), after)
  if (after === null) assert.deepEqual([...seen], [null], 'no second strike to see')
  assert.equal(edits.length, blasts)
})

test('the SF bridge sends the strength with the step it is for, and nothing without the tool', async t => {
  const { createMoverBridge } = await import('../places/sf/main/physics-bridge.ts')
  const asks: Ask[] = [], noop = () => {}
  const saved = globalThis.Worker
  t.after(() => { globalThis.Worker = saved })
  Object.assign(globalThis, { Worker: class extends EventTarget { postMessage(ask: Ask) { asks.push(ask) } terminate() {} } })
  const { me, core } = course({ fps: 60 })
  let ticking = false
  const bridge = await createMoverBridge({
    query: new URLSearchParams(), moverBudget: { tier: 0 }, getPodiumActive: () => false,
    core, getInner: () => core, getMe: () => me, getResetInProgress: () => false,
    getTelemetry: () => null, getRubble: () => null, createToldScratch, ball, shots: noop,
    world: { stats: { stale: 0 } }, smoke: {}, water: { landings: [] }, march: { rain: 0 }, off: new Set(),
    getRewind: () => null, getShadow: () => null, getThrown: () => [], getStreetLife: () => null,
    getBodies: () => 1, setBodies: noop, getTicking: () => ticking, setTicking: (on: boolean) => { ticking = on },
    getTickSentAt: () => 0, setTickSentAt: noop, getAlive: () => ({}), getWorldPace: () => 1, getFlames: () => [],
    folkClock: { now: () => 0 },
  } as unknown as MoverBridgeDeps)
  t.after(() => bridge.moverWorker?.terminate())
  const step = () => {
    asks.length = 0
    ticking = false
    bridge.fallOn(1 / 60)
    const sent = asks.filter(a => a.tick !== undefined)
    assert.equal(sent.length, 1)
    return sent[0]
  }
  assert.equal('smash' in step(), false, 'an ordinary session has no such word')
  let smash: { id: number; mass: number } | null = null
  const port = bridge.mover as StrikePort
  port.localStrike = { wantsStep: () => true, step: noop, reset: noop, cancel: noop, smash: () => smash }
  assert.equal('smash' in step(), false)
  smash = { id: me.id, mass: SUSTAINED_MASS }
  assert.deepEqual(step().smash, smash)
  smash = null
  assert.equal('smash' in step(), false)
})

/** One walker's row as the core says it, on both feet. */
const liveRow = (id: number, speed: number) => {
  const words = new Uint32Array(14)
  words.set([LIVE, 12, id, 0, 2])
  new Float32Array(words.buffer)[3] = speed
  return words
}

// The bridge hands the core's count of what the runner broke to the tool, with the step it came from. Without it the
// release after a wall would fire the charged blast.
test('the SF bridge hands the count of broken walls to the tool, and letting go then strikes nothing', async t => {
  const { createMoverBridge } = await import('../places/sf/main/physics-bridge.ts')
  const noop = () => {}, saved = globalThis.Worker
  t.after(() => { globalThis.Worker = saved })
  Object.assign(globalThis, { Worker: class extends EventTarget { postMessage() {} terminate() {} } })
  const { controls } = controlsFor(t)
  const { me, core } = course({ fps: 60 })
  for (const counted of [true, false]) {
    let ticking = false
    const bridge = await createMoverBridge({
      query: new URLSearchParams(), moverBudget: { tier: 0 }, getPodiumActive: () => false,
      core, getInner: () => core, getMe: () => player, getResetInProgress: () => false,
      getTelemetry: () => null, getRubble: () => null, createToldScratch, readInto, ball, shots: () => ({ heard: noop }),
      world: { stats: { stale: 0, made: 0 } }, smoke: {}, water: { landings: [] }, march: { rain: 0 }, off: new Set(),
      getRewind: () => null, getShadow: () => null, getThrown: () => [], getStreetLife: () => null,
      getBodies: () => 1, setBodies: noop, getTicking: () => ticking, setTicking: (on: boolean) => { ticking = on },
      getTickSentAt: () => 0, setTickSentAt: noop, getWorldPace: () => 1, getFlames: () => [],
      getAlive: () => ({ riding: null, tune: { crashFeel: 0 }, heard: noop, things: [] }), getEars: () => null, getCleave: () => null,
      getPillars: () => null, getLocalRagdolls: () => null,
      folkClock: { now: () => 0 }, report: { notes: [] }, spent: { heard: 0 },
    } as unknown as MoverBridgeDeps)
    t.after(() => bridge.moverWorker?.terminate())
    const player = Object.create(me, {
      feet: { value: { at: [0, 0, 6], yaw: 0, speed: 0 } }, aloft: { value: false }, heard: { value: noop }, drawn: { value: noop },
    })
    const edits: unknown[] = []
    const tool = localStrike(controls, player, {
      world_stops: (_x, y, z) => Number(z === 0 || y < 0), world_kind: () => MAT.PLASTER,
    }, (...args) => edits.push(args), () => false)
    ;(bridge.mover as StrikePort).localStrike = tool
    tool.pick(true)
    assert.ok(controls.press)
    // One step asked for and answered, as the worker answers it. The player's own row is a living one (LIVE).
    const reply = (smashed?: number) => {
      bridge.fallOn(1 / 60)
      assert.ok(ticking, 'a step was asked for')
      bridge.mover.onmessage?.(new MessageEvent('message', { data: {
        words: liveRow(me.id, 70), step: true, steppedSeconds: 1 / 60, simDt: 1 / 60, steps: 2, ms: 1, bodies: 1, tried: 0,
        released: false, burning: 0, flowing: false, age: 0, ...(smashed === undefined ? {} : { smashed }),
      } }))
    }
    controls.press(true)
    for (let i = 0; i < 33; i++) reply()
    assert.ok(tool.smash(), 'sustained')
    reply(counted ? 1 : undefined)
    controls.press(false)
    for (let i = 0; i < 12; i++) reply(counted ? 0 : undefined)
    assert.equal(edits.length, counted ? 0 : 1, counted ? 'it broke a wall: no blast' : 'nothing counted: the charged blast')
    tool.pick(false)
  }
})
