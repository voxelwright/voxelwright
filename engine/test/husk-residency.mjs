// Which full mesh cars stay on the GPU (#1861, page/husk-residency.ts), with no browser: the planner, the street cast
// and the controller over a fake street pass. The fault it guards: every shipped pack loaded at boot and none was ever
// dropped, so a fleet of twenty wanted 1.2 GB on a desktop and 442 MB on a phone.
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { huskStreet, setHuskStreet } from '../page/husk-car.ts'
import { streetSculptIds } from '../page/sculpted-car-release.ts'
import { createCarSummon } from '../page/summon.ts'
import {
  CAST_TURN_MS, HUSK_RESIDENT_CAP, HUSK_RETRY_MS, NEED_CAST, NEED_RIDDEN, NEED_SUMMONED, STREET_CAST,
  createHuskResidency, expectedNeeds, expectModel, isModelExpected, onExpectModel, planHuskResidency, streetCast,
} from '../page/husk-residency.ts'

let count = 0
const check = async (name, run) => { await run(); count++; console.log(`ok ${name}`) }
const wants = (o) => new Map(Object.entries(o))
const fleet = Array.from({ length: 20 }, (_, i) => `car_${i}`)
// #2267. Drive the real placement path on foot over a clear road and a phone release.
// A renderer slot can exist even for a model the release cannot draw.
await check('four Valet calls park four cars within 10 s and report every outcome', async () => {
  const previous = huskStreet()
  const models = streetSculptIds(null, 'phone', ['saloon', 'bus'], ['saloon', 'bus'].map(id => ({
    id, format: 'vlod1', base: { url: id + '.vlod' },
  })))
  assert.deepEqual(models, ['saloon'])
  setHuskStreet({ sculptedModels: models, knowsModel: () => true, hasFullPackReady: () => true })
  let now = 0, intro = false, road = true, stage = true, stalled = false, failLoad = false
  const events = [], notices = [], parked = [], things = []
  const alive = {
    things, riding: null,
    where: t => t.at && { at: t.at, front: [1, 0, 0] },
    spawn(data) {
      const t = { ...data, alive: stage }
      things.push(t)
      return stalled ? new Promise(resolve => setTimeout(() => resolve(t), 11_000)) : t
    },
    place(t, at) { t.at = at; parked.push(t) },
    vanish(t) { t.alive = false },
  }
  mock.timers.enable({ apis: ['setTimeout'] })
  mock.method(performance, 'now', () => now)
  const tick = async ms => {
    now += ms
    mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    const valet = createCarSummon({
      land: { top_at: () => road ? 6 : 0, ground_at: () => 0, feet_at: () => 0, world_kind: () => 0 },
      alive, origin: () => ({ x: 0, z: 0, yaw: 0 }), street: () => null,
      hud: { notice(message) { notices.push(message) } },
      event: (kind, data) => events.push({ kind, data }),
      introGate: () => intro, requireSculpted: true,
      async loadFleetCar(id) {
        if (failLoad) throw new Error('offline')
        return { husk: { id }, size: [44, 15, 19], cells: [], motor: { front: 0, feet: [] } }
      },
    })
    const call = async (reason, model = 'saloon', color = 'Red') => {
      await tick(600)
      const start = now, n = events.length, messages = notices.length
      const car = await valet.summon({ model, color })
      const result = events[n + 1]
      assert.equal(result?.kind, 'summon_result', 'missing summon_result')
      assert.equal(events[n].kind, 'summon')
      assert.equal(events.length, n + 2)
      assert.deepEqual(result.data, { ok: reason === 'delivered', reason, ms: now - start })
      assert.ok(now - start <= 10_000)
      assert.equal(notices.length, messages + 1)
      if (reason === 'delivered') {
        assert.ok(car?.alive && car === parked.at(-1) && car === valet.car)
        assert.equal(parked.filter(t => t.alive).length, 1)
      } else {
        assert.equal(car, null)
        assert.ok(valet.failure && valet.failure === notices.at(-1))
      }
    }
    for (let i = 0; i < 4; i++) await call('delivered')
    assert.equal(parked.length, 4)
    assert.deepEqual(valet.models, models)
    assert.equal(await valet.summon(), null)
    assert.equal(events.at(-1).data.reason, 'cooldown')
    await call('model_not_drawable', 'bus')
    intro = true
    await call('intro_gate')
    intro = false
    alive.riding = valet.car
    await call('already_riding')
    alive.riding = null
    road = false
    await call('no_landing_spot')
    road = true
    stage = false
    await call('staging_failed')
    stage = true
    failLoad = true
    await call('load_failed', 'saloon', 'Blue')
    failLoad = false
    stalled = true
    await tick(600)
    const late = valet.summon()
    await tick(0)
    assert.equal(await valet.summon(), null)
    assert.equal(events.at(-1).data.reason, 'busy')
    await tick(10_000)
    assert.equal(await late, null)
    assert.deepEqual(events.at(-1), { kind: 'summon_result', data: { ok: false, ms: 10_000, reason: 'timeout' } })
    stalled = false
    await call('delivered')
    await tick(1000)
    assert.equal(parked.length, 5, 'a late spawn must never land')
    assert.deepEqual(things.filter(t => t.alive), [valet.car])
    assert.equal(events.at(-1).data.reason, 'delivered')
    assert.equal(events.filter(e => e.kind === 'summon_result').length, events.filter(e => e.kind === 'summon').length)
  } finally {
    setHuskStreet(previous)
    mock.restoreAll()
    mock.timers.reset()
  }
})

// Exercise the actual Valet path. Advance the upload clock without a browser or wall-clock sleeps.
async function coldSummon(run) {
  const id = 'toro_furia_60'
  const state = { ready: false, failed: false, deliveries: 0, results: [], notices: [], pinnedAtLoad: false, polls: 0 }
  const previous = huskStreet()
  let now = 0
  mock.timers.enable({ apis: ['setTimeout'] })
  mock.method(performance, 'now', () => now)
  setHuskStreet({
    knowsModel: model => model === id,
    packError: () => state.failed ? 'upload failed' : null,
    hasFullPackReady(model, allLevels) {
      assert.equal(allLevels, true)
      assert.equal(model, id)
      state.polls++
      return state.ready
    },
  })
  const tick = async (ms = 16) => {
    now += ms
    mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  try {
    const valet = createCarSummon({
      land: { top_at: () => 6, ground_at: () => 0, feet_at: () => 0, world_kind: () => 0 },
      origin: () => ({ x: 0, z: 0, yaw: 0 }), street: () => null,
      hud: { notice(message) { state.notices.push(message) } },
      event(kind, data) { if (kind === 'summon_result') state.results.push(data) },
      alive: {
        things: [], where: () => null, place() {},
        spawn(data) { state.deliveries++; return { ...data, alive: true } },
      },
      async loadFleetCar(model) {
        state.pinnedAtLoad = isModelExpected(model)
        return { husk: { id }, size: [1, 1, 1], cells: [1], motor: { front: 0, feet: [] } }
      },
    })
    const result = valet.summon({ model: id, color: 'Red' })
    await tick(0)
    assert.equal(state.deliveries, 0, 'a cold car must not spawn as a stand-in')
    assert.ok(state.pinnedAtLoad && isModelExpected(id))
    assert.ok(state.polls > 0)
    await run({ state, valet, tick, result })
    assert.equal(isModelExpected(id), false, 'release the preload on every exit')
  } finally {
    setHuskStreet(previous)
    mock.restoreAll()
    mock.timers.reset()
  }
}

await check('Valet delivers once after 31 cold ticks', () => coldSummon(async ({ state, tick, result, valet }) => {
  for (let i = 0; i < 31; i++) {
    await tick()
    assert.equal(state.deliveries, 0)
  }
  state.ready = true
  await tick()
  assert.equal(await result, valet.car)
  assert.deepEqual(state.results, [{ ok: true, reason: 'delivered', ms: 512 }])
  assert.equal(state.deliveries, 1)
}))

await check('clearing Valet cancels even on the tick the upload finishes', () => coldSummon(async ({ state, tick, result, valet }) => {
  valet.clear()
  state.ready = true
  await tick()
  assert.equal(await result, null)
  assert.equal(state.deliveries, 0)
  assert.deepEqual(state.notices, [])
  assert.deepEqual(state.results, [{ ok: false, reason: 'cancelled', ms: 16 }])
}))

for (const failure of ['upload error', 'timeout']) {
  await check(`Valet reports ${failure} without spawning a stand-in`, () => coldSummon(async ({ state, tick, result }) => {
    state.failed = failure === 'upload error'
    const ms = state.failed ? 16 : 10_000
    await tick(ms)
    assert.equal(await result, null)
    assert.equal(state.deliveries, 0)
    assert.equal(state.notices.length, 1)
    assert.deepEqual(state.results, [{ ok: false, reason: state.failed ? 'upload_failed' : 'timeout', ms }])
  }))
}

await check('Valet delivers without spinning when husk street pass is absent (?off=husk)', async () => {
  const previous = huskStreet()
  let deliveries = 0
  setHuskStreet(null)
  try {
    const valet = createCarSummon({
      land: { top_at: () => 6, ground_at: () => 0, feet_at: () => 0, world_kind: () => 0 },
      origin: () => ({ x: 0, z: 0, yaw: 0 }), street: () => null,
      hud: { notice(msg) { assert.ok(!msg.includes('Could not prepare'), `unexpected failure notice: ${msg}`) } },
      alive: {
        things: [], where: () => null, place() {},
        spawn(data) { deliveries++; return { ...data, alive: true } },
      },
      async loadFleetCar() {
        return { husk: { id: 'toro_furia_60' }, size: [1, 1, 1], cells: [1], motor: { front: 0, feet: [] } }
      },
    })
    const car = await valet.summon({ model: 'toro_furia_60', color: 'Red' })
    assert.ok(car && deliveries === 1)
    assert.equal(isModelExpected('toro_furia_60'), false)
  } finally {
    setHuskStreet(previous)
  }
})

await check('the nearest missing model loads first, and nothing is dropped below the cap', () => {
  assert.deepEqual(planHuskResidency(wants({ a: 50, b: 10, c: 90 }), ['c'], 3), { load: 'b', evict: [] })
  assert.deepEqual(planHuskResidency(wants({ a: 50 }), ['a'], 3), { load: null, evict: [] })
})

await check('at the cap an unwanted model goes first, then the farthest', () => {
  assert.deepEqual(planHuskResidency(wants({ a: 10, b: 900, d: 20 }), ['a', 'b', 'c'], 3), { load: 'd', evict: ['c'] })
  assert.deepEqual(planHuskResidency(wants({ a: 10, b: 900, c: 100, d: 20 }), ['a', 'b', 'c'], 3), { load: 'd', evict: ['b'] })
})

await check('two cars at similar distances do not swap, and the ridden or summoned car is never dropped', () => {
  assert.deepEqual(planHuskResidency(wants({ a: 100, b: 90 }), ['a'], 1), { load: null, evict: [] })
  assert.deepEqual(planHuskResidency(wants({ a: 100, b: 60 }), ['a'], 1), { load: 'b', evict: ['a'] })
  assert.deepEqual(planHuskResidency(wants({ a: NEED_RIDDEN, b: 0 }), ['a'], 1), { load: null, evict: [] })
  assert.deepEqual(planHuskResidency(wants({ a: NEED_SUMMONED, b: NEED_RIDDEN }), ['a'], 1), { load: null, evict: [] })
})

await check('the street cast fits under the cap, is stable, and the whole fleet gets a turn', () => {
  for (const v of ['desktop', 'phone']) assert.ok(STREET_CAST[v] < HUSK_RESIDENT_CAP[v], v)
  const size = STREET_CAST.desktop
  assert.deepEqual(streetCast(fleet, size, 0), streetCast([...fleet].reverse(), size, CAST_TURN_MS - 1))
  const before = streetCast(fleet, size, 0), after = streetCast(fleet, size, CAST_TURN_MS)
  assert.equal(after.filter((id) => before.includes(id)).length, size - 1, 'one model changes each turn')
  const met = new Set(fleet.flatMap((_, i) => streetCast(fleet, size, i * CAST_TURN_MS)))
  assert.equal(met.size, fleet.length)
  assert.equal(streetCast(fleet.slice(0, 3), size, 0).length, 3)
})

const rig = (variant, demand, fail = new Set(), uploaded = async () => {}, phoneMin) => {
  const held = new Set(); let most = 0
  const events = []
  const r = createHuskResidency({
    variant, demand, phoneMin, urls: new Map(fleet.map((id) => [id, [`${id}.bin`]])),
    host: {
      async loadModel(id) { if (fail.has(id)) throw new Error('404'); held.add(id); most = Math.max(most, held.size); return { id } },
      demoteToLod2(id) { assert.ok(held.delete(id), `${id} was not loaded`); return true },
      whenModelReady: uploaded,
    },
    onLoaded: (id) => events.push(id), onFailed: (id) => events.push(`!${id}`),
  })
  return { r, held, events, most: () => most }
}

await check('a model whose car is not in the world yet loads like a summoned one, and keeps its place until let go', async () => {
  const near = wants({ car_1: 400, car_2: 500 })
  const { r, held } = rig('phone', (out) => { for (const [id, d] of near) out.set(id, d); expectedNeeds(out) })
  const release = expectModel('car_9')
  await r.tick(0)
  assert.deepEqual([...held], ['car_9'], 'before the traffic')
  for (let i = 3; i < 9; i++) near.set(`car_${i}`, 10)
  for (let i = 0; i < 12; i++) await r.tick(i)
  assert.ok(held.has('car_9'), 'traffic beside the player does not push it out')
  release()
  near.set('car_10', 5)
  for (let i = 0; i < 12; i++) await r.tick(i)
  assert.ok(!held.has('car_9') && held.has('car_10'))
})

await check('phone min holds the nearest pack against churn and releases excess packs after med', async () => {
  let min = true, near = 1, summon = false
  const t = rig('phone', out => {
    out.set('car_0', NEED_RIDDEN)
    for (let i = 1; i < 4; i++) out.set('car_' + i, i === near ? 1 : 50)
    if (summon) out.set('car_3', NEED_SUMMONED)
  }, undefined, undefined, () => min)
  await t.r.tick(0)
  await t.r.tick(10)
  near = 2
  for (let ms = 100; ms < 5000; ms += 250) assert.equal(t.r.tick(ms), null)
  assert.equal(await t.r.tick(5100), 'car_2')
  summon = true
  assert.equal(await t.r.tick(5200), 'car_3')
  min = false
  await t.r.tick(5300)
  await t.r.tick(5400)
  assert.equal(t.held.size, 4)
  min = true
  await t.r.tick(5500)
  assert.deepEqual([...t.held].sort(), ['car_0', 'car_3'])
})

await check('a drive past twenty models never holds more than the cap', async () => {
  for (const variant of ['desktop', 'phone']) {
    let at = 0
    const t = rig(variant, (out) => fleet.forEach((id, i) => out.set(id, Math.abs(i * 100 - at) + 1)))
    for (let now = 0; now < 2000; now++) { at = now; await t.r.tick(now) }
    assert.ok(t.most() <= HUSK_RESIDENT_CAP[variant], `${variant} held ${t.most()}`)
    assert.ok(new Set(t.events).size === fleet.length, `${variant} loaded ${new Set(t.events).size} models`)
    assert.ok(t.events.length < fleet.length * 2, `${variant} loaded ${t.events.length} packs for ${fleet.length} models`)
    assert.deepEqual([...t.held].sort(), [...t.r.resident].sort())
  }
})

await check('a summoned car loads past a full cast, one load at a time', async () => {
  let summoned = false
  const t = rig('phone', (out) => { fleet.slice(0, 8).forEach((id, i) => out.set(id, NEED_CAST + i)); if (summoned) { out.set('car_19', NEED_SUMMONED); out.set('not_shipped', NEED_RIDDEN) } })
  for (let now = 0; now < 10; now++) await t.r.tick(now)
  assert.equal(t.held.size, HUSK_RESIDENT_CAP.phone)
  summoned = true
  const first = t.r.tick(20)
  assert.equal(t.r.loading, 'car_19')
  assert.equal(t.r.tick(20), null, 'no second load while one runs')
  assert.equal(await first, 'car_19')
  assert.equal(t.held.size, HUSK_RESIDENT_CAP.phone)
})

await check('a failed pack waits before it is tried again and does not block the next one', async () => {
  const t = rig('desktop', (out) => { out.set('car_0', 5); out.set('car_1', 9) }, new Set(['car_0']))
  await t.r.tick(0); await t.r.tick(1); await t.r.tick(2)
  assert.deepEqual(t.events, ['!car_0', 'car_1'])
  await t.r.tick(HUSK_RETRY_MS + 1)
  assert.deepEqual(t.events, ['!car_0', 'car_1', '!car_0'])
})

await check('a pack whose upload fails gives its place back and waits its turn', async () => {
  const bad = new Set(['car_0'])
  const t = rig('desktop', (out) => { out.set('car_0', 5); out.set('car_1', 9) }, new Set(), async (id) => { if (bad.has(id)) throw new Error('out of memory') })
  assert.equal(await t.r.tick(0), null)
  assert.deepEqual([[...t.held], [...t.r.resident], t.r.loading], [[], [], null])
  await t.r.tick(1)
  assert.deepEqual([...t.r.resident], ['car_1'])
  bad.clear()
  assert.equal(await t.r.tick(HUSK_RETRY_MS + 1), 'car_0')
  assert.deepEqual(t.events, ['car_0', '!car_0', 'car_1', 'car_0'])
})

await check('the next pack waits until the last one is on the GPU, uploaded or failed', async () => {
  const done = []
  const t = rig('desktop', (out) => { out.set('car_0', 5); out.set('car_1', 9); out.set('car_2', 12) }, new Set(), () => new Promise((ok, no) => done.push({ ok, no })))
  const settle = () => new Promise((r) => setTimeout(r, 0))
  const first = t.r.tick(0)
  await settle()
  assert.deepEqual(t.events, ['car_0'])
  assert.equal(t.r.tick(1), null, 'car_0 is still uploading')
  done[0].ok(); await first
  const second = t.r.tick(2)
  await settle()
  assert.equal(t.r.tick(3), null, 'car_1 is still uploading')
  done[1].no(new Error('out of memory')); await second
  void t.r.tick(4)
  await settle()
  assert.deepEqual(t.events, ['car_0', 'car_1', '!car_1', 'car_2'])
})

await check('expectModel wakes listeners immediately and clears on release (#1645)', () => {
  let wakes = 0
  const unsub = onExpectModel(() => { wakes++ })
  const drop = expectModel('hoshi_wrt')
  assert.equal(wakes, 1)
  assert.equal(isModelExpected('hoshi_wrt'), true)
  const out = new Map()
  expectedNeeds(out)
  assert.equal(out.get('hoshi_wrt'), NEED_SUMMONED)
  drop()
  assert.equal(isModelExpected('hoshi_wrt'), false)
  unsub()
})

await check('nearby parked living cars (dist*0.05 >= 0) never block a ridden car or exceed phoneMin cap (#1645)', async () => {
  let min = false, riding = null
  const t = rig('phone', (out) => {
    out.set('car_0', 0)     // parked living car at dist=0 (0 * 0.05)
    out.set('car_1', 5)     // parked living car at dist=100 (100 * 0.05)
    out.set('car_2', 10)    // parked living car at dist=200 (200 * 0.05)
    if (riding) out.set(riding, NEED_RIDDEN)
  }, undefined, undefined, () => min)
  await t.r.tick(0); await t.r.tick(1); await t.r.tick(2)
  assert.equal(t.held.size, 3)
  min = true
  await t.r.tick(3)
  assert.equal(t.held.size, 2, 'phoneMin downshift sheds parked cars down to cap=2')
  riding = 'car_2'
  assert.equal(await t.r.tick(4), 'car_2', 'ridden third car evicts a parked car immediately under phoneMin')
  assert.equal(t.held.size, 2)
  assert.ok(t.held.has('car_2'))
})

console.log(`${count} husk residency checks passed`)
