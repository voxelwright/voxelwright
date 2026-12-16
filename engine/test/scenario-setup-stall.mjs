// A scenario's setup that waits on a load which never settles must name where it is and route round it, not hold the
// whole run for ever (the night police chase hung > 180 s inside `setupScenario` on the ROG Ally, 2026-12-16, #1664).
// No GPU, no page: `createScenarios` over a stand-in engine whose summon and spawn answers are held open by hand.
//
//   node engine/test/scenario-setup-stall.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { createScenarios } from '../page/scenarios.ts'
import { withSetupDeadline } from './scenarios.mjs'

const never = () => new Promise(() => {})
/** Fails the test if `work` is still going after `ms`: what the unbounded setup did (held for ever). */
const within = (work, ms = 20_000) => {
  let timer
  return Promise.race([work, new Promise((_, no) => { timer = setTimeout(() => no(new Error('setup held for ever')), ms) })]).finally(() => clearTimeout(timer))
}

/** An engine with flat ground and one straight road: enough for the chase to stage cars. */
function fakeEngine({ summon, spawn }) {
  const things = []
  let riding = null
  const car = (id) => ({ id, alive: true, motor: { front: 0 } })
  let ids = 0
  return {
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, hour: 12, rain: 0, fog: 0,
    me: { on: false, walk() {} },
    world: { stats: { stale: 0, ready: 1 } },
    ground: () => 10, feet: () => 100, kind: () => 0, pick: async () => null, pickTool() {}, strike() {},
    fineCar: (low) => ({ low }),
    carSummon: { summon },
    police: { setWanted() {}, stars: 0, clear() {} },
    street: { ready: true, warmAt() {}, roads: () => [{ key: 'r', lanes: 2, flags: 0, next: [], line: [525000, 676000, 526000, 675000], open: true }], rng: 1 },
    alive: {
      things,
      get riding() { return riding },
      spawn: spawn ?? (async () => { const t = car(++ids); things.push(t); return t }),
      place() {}, kick() {}, mount(t) { riding = t }, vanish(t) { t.alive = false },
      where: (t) => ({ at: [0, 0, 0], rot: [0, 0, 0, 1], front: [1, 0, 0] }),
      look: () => ({ parts: [{}] }), damage: () => null, hit() {},
    },
  }
}

test('a summon that never settles is named and the coupe takes its place (#1664)', async () => {
  const scenarios = createScenarios(fakeEngine({ summon: never }), { stallMs: 120 })
  const res = await within(scenarios.setup('night-police-chase', { seed: 1 }))
  assert.equal(res.ok, true)
  assert.equal(res.meta.vehicle, 'coupe')
  assert.ok(res.meta.stalls.includes('summon-polygon'), `the stalled step is named: ${res.meta.stalls}`)
  assert.equal(scenarios.stage, 'done')
})

test('when no car can be made either, the setup fails naming the step, not hanging (#1664)', async () => {
  const scenarios = createScenarios(fakeEngine({ summon: never, spawn: never }), { stallMs: 100 })
  await assert.rejects(
    within(scenarios.setup('night-police-chase', { seed: 1 })),
    (err) => /no player car was made/.test(err.message) && /spawn-car|summon-polygon/.test(err.message),
  )
})

test('a setup the page never answers is cut at the deadline and says the step it was on (#1664)', async () => {
  const page = { evaluate: async () => 'summon-polygon' }
  await assert.rejects(withSetupDeadline(page, 'night-police-chase', never(), 80), /did not finish setting up.*"summon-polygon"/)
  const held = { evaluate: () => never() }
  const t0 = Date.now()
  await assert.rejects(withSetupDeadline(held, 'night-police-chase', never(), 50), /did not answer when asked where it was/)
  assert.ok(Date.now() - t0 < 8000)
  assert.equal(await withSetupDeadline(page, 'x', Promise.resolve({ ok: true }), 80).then((r) => r.ok), true)
})

test('a summon that arrives after it was given up on is taken out of the world, not left untracked (#1664)', async () => {
  let deliver
  const eng = fakeEngine({ summon: () => new Promise((res) => { deliver = res }) })
  const scenarios = createScenarios(eng, { stallMs: 100 })
  const res = await within(scenarios.setup('night-police-chase', { seed: 1 }))
  assert.equal(res.meta.vehicle, 'coupe')
  const stray = { id: 999, alive: true, motor: { front: 0 } }
  deliver(stray)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(stray.alive, false, 'the late car was vanished')
})

test('only the chase gives up on a slow spawn; other scenarios still wait for their cars (#1664)', async () => {
  let release
  const slow = new Promise((res) => { release = res })
  const eng = fakeEngine({ summon: never, spawn: () => slow })
  const scenarios = createScenarios(eng, { stallMs: 60 })
  const setup = scenarios.setup('pileup-intersection', { seed: 1 })
  const state = await Promise.race([setup.then(() => 'done'), new Promise((r) => setTimeout(() => r('waiting'), 700))])
  assert.equal(state, 'waiting', 'a slow spawn outside the chase is waited for, past the chase\'s stall time')
  release({ id: 1, alive: true, motor: { front: 0 } })
})

test('a setup that rejects leaves no deadline timer behind (#1664)', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length
  const before = timers()
  await assert.rejects(withSetupDeadline({ evaluate: async () => null }, 'x', Promise.reject(new Error('boom')), 60_000), /boom/)
  assert.equal(timers(), before)
})
