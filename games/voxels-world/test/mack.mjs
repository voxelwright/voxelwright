// Local identity, the gift and the restart boundary. The city drive is in sf-act-zero.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { alias, checkpoint, FACES, introSession, STARTERS, starterCar, starterIds } from '../../../engine/page/driver.ts'
import { bindOpening, startOpening, waitForOpeningCar } from '../places/sf/intro/opening.ts'
import { buyCar, ownedCars } from '../places/sf/auto-stores.ts'
import { createWallet } from '../../../engine/page/money.ts'
import { localHistory } from '../places/sf/north-beach.ts'
import { replayIntro } from '../../../engine/page/remember.ts'
import { openSave, SAVE_KEY, SAVE_VERSION } from '../../../engine/page/save.ts'
import { sfPackedRoster, SF_PLAYER_SKIN } from '../../../engine/page/sf-resident-roster.ts'

const identity = { name: 'Nova Tide', avatar: FACES[2] }
const driver = { ...identity, starter: 'hoshi_wrt' }
const playing = record => startOpening(new URLSearchParams(), record, true, true)
function disk() {
  const state = new Map(), writes = []
  const storage = {
    getItem: key => state.get(key) ?? null,
    setItem(key, value) {
      if (key === SAVE_KEY) writes.push(JSON.parse(value))
      state.set(key, value)
    },
    removeItem: key => state.delete(key),
  }
  return { state, writes, open: options => openSave({ storage, ...options }) }
}

test('each starter keeps its metallic finish across the bay and Valet without overriding resprays', () => {
  for (const model of Object.keys(STARTERS)) {
    assert.deepEqual(starterCar(model).respray, { colour: STARTERS[model].colour, finish: 0 })
  }
  const pearl = { colour: '#2255aa', finish: 1 }
  assert.deepEqual(starterCar('hoshi_wrt', pearl).respray, pearl)
  assert.equal(starterCar('hoshi_wrt', null).respray, undefined)
})

test('the terminal offers just the packed local player and resident skins', () => {
  const cast = JSON.parse(readFileSync(new URL('../../../engine/sf/characters/manifest.json', import.meta.url)))
  assert.deepEqual(FACES, [SF_PLAYER_SKIN, ...sfPackedRoster(cast).residents])
  assert.equal(alias('  Noｖa  Ｔide '), 'Nova Tide')
  assert.equal(alias('雲 六'), '雲 六')
  for (const name of ['', '    ', '<img>', 'A\u200bB', '\u202eFake', '*'.repeat(4), 'x'.repeat(25)]) assert.equal(alias(name), '')
})

test('an invalid face, unknown car or incomplete checkpoint cannot grant keys', async () => {
  const save = openSave({ storage: null })
  for (const change of [{ name: '' }, { name: '  Untrimmed ' }, { avatar: 'https://invalid.test/face' },
    { avatar: 'npc-s06-bodega-clerk' }, { starter: 'furia' }, { starter: 'constructor' }]) {
    assert.throws(() => save.set('driver', { ...driver, ...change }))
    await assert.rejects(introSession(save).giveKeys({ ...driver, ...change }))
  }
  for (const bay of [{ stage: 'id', driver }, { stage: 'starter' }, { stage: 'keys', driver: identity },
    { stage: 'message', driver: { ...driver, starter: 'none' } }, { stage: 'handoff', driver, respray: { colour: 'bad' } }, { stage: 'done' }]) {
    assert.throws(() => introSession(save).resumeAt(bay))
  }
  for (const run of [-1, 1.25, 'wrong']) assert.throws(() => save.set('intro', { state: 'unseen', run }))
  assert.equal(save.get('owned'), null)
  assert.equal(save.get('driver'), null)
})

test('a cold first car can finish loading after 30 seconds without concealing a failure or a cancelled preview', async t => {
  let elapsed = 0, status = 'loading'
  const car = { alive: true, hero: {}, state: {} }
  const alive = { heroStatus: () => ({ status }) }
  t.mock.method(performance, 'now', () => elapsed)
  const original = globalThis.requestAnimationFrame
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original
    else delete globalThis.requestAnimationFrame
  })
  globalThis.requestAnimationFrame = callback => {
    elapsed += 1000
    if (elapsed === 32000) status = 'ready'
    assert.ok(elapsed <= 125000, 'a model that never finishes must offer recovery')
    callback(elapsed)
  }
  assert.ok(await waitForOpeningCar(alive, car))
  assert.equal(elapsed, 32000)
  status = 'failed'
  assert.equal(await waitForOpeningCar(alive, car, () => true), false)
  status = 'loading'
  assert.equal(await waitForOpeningCar(alive, car, () => false), false)
  assert.equal(elapsed, 32000)
  assert.equal(await waitForOpeningCar(alive, car, () => true), false)
})

test('the picker withholds a Factory car until the renderer replaces its collision body', async t => {
  const body = { meshDrawn: false }
  const car = { alive: true, state: {}, coarseMesh: {}, husk: { id: 'hoshi_wrt' } }
  let frames = 0
  const alive = {
    heroStatus: () => ({ status: frames ? 'ready' : 'loading' }),
    pieces: t => { assert.equal(t, car); return { body } },
  }
  const original = globalThis.requestAnimationFrame
  t.after(() => {
    if (original) globalThis.requestAnimationFrame = original
    else delete globalThis.requestAnimationFrame
  })
  globalThis.requestAnimationFrame = cb => { assert.ok(++frames <= 2); body.meshDrawn = frames === 2; cb(0) }
  assert.equal(await waitForOpeningCar(alive, car), true)
  assert.ok(body.meshDrawn)
  alive.heroStatus = () => ({ status: 'failed' })
  assert.equal(await waitForOpeningCar(alive, car), false, 'fail immediately if the model could not load')
})

test('each confirmed starter publishes the ID, paint, one car and recovery point together', async () => {
  assert.deepEqual(starterIds, ['hoshi_wrt', 'valor_duelist', 'saloon'])
  for (const starter of starterIds) {
    const d = disk(), save = d.open(), issued = { ...identity, starter }
    for (const bay of [{ stage: 'reveal' }, { stage: 'id' }, { stage: 'starter', identity }]) {
      introSession(save).resumeAt(bay)
      const restored = d.open()
      assert.deepEqual(checkpoint(restored), bay)
      assert.ok(playing(restored.get('intro')))
      assert.equal(restored.get('driver'), null)
      assert.equal(restored.get('owned'), null)
    }
    const before = d.writes.length
    await introSession(save).giveKeys(issued)
    assert.equal(d.writes.length, before + 1)
    const restored = d.open()
    assert.deepEqual(restored.get('driver'), issued)
    assert.deepEqual(checkpoint(restored), { stage: 'keys', driver: issued })
    assert.equal(restored.get('owned'), null, 'Mack does not write purchases')
    const cars = restored.collection()
    assert.equal(cars.length, 1)
    assert.equal(cars[0].model, starter)
    assert.equal(cars[0].respray.colour, STARTERS[starter].colour)
    assert.deepEqual(cars[0].respray, starterCar(starter).respray)
    for (const stage of ['exit', 'street', 'message', 'handoff']) {
      introSession(save).resumeAt({ stage, driver: issued })
      assert.deepEqual(checkpoint(d.open()), { stage, driver: issued })
    }
    assert.ok(introSession(save).finish('done'))
    save.close()
    assert.equal(playing(d.open().get('intro')), false)
    assert.equal(checkpoint(d.open()), null)
  }
})

test('a replay, including a second open tab, cannot double-award, repaint a purchase or reset rewards', async () => {
  const d = disk(), first = d.open(), other = d.open()
  const purchase = { model: 'saloon', bought: 567, respray: { colour: '#cd8502', finish: 2 } }
  const money = { balance: 100, earned: 225, spent: 125 }
  first.set('owned', { cars: [purchase] })
  first.set('money', money)
  first.prefs.setItem('vw.north-beach.v1', JSON.stringify({ deliveries: 3, clean: 1, jump: true, rep: 54 }))
  const original = { ...driver, starter: 'saloon' }
  await introSession(first).giveKeys(original)
  await introSession(other).giveKeys({ ...driver, name: 'Aster Sky' })
  replayIntro(other)
  await introSession(other).giveKeys({ ...driver, starter: 'valor_duelist' })
  const saved = d.open()
  assert.deepEqual(saved.get('driver'), original)
  assert.deepEqual(saved.get('owned'), { cars: [purchase] })
  assert.deepEqual(saved.get('money'), money)
  assert.equal(saved.prefs.getItem('village.name'), null)
  const history = localHistory(saved.prefs)
  assert.ok(history.clean && history.bronze && history.rep === 54)
})

test('a purchase interleaved with the keys keeps both cars, the paid paint and exactly one debit', async () => {
  const paint = { colour: '#127c7a', finish: 2 }
  for (const starter of ['hoshi_wrt', 'saloon']) for (const purchaseFirst of [false, true]) {
    const d = disk(), shop = d.open({ now: () => 100 }), bay = d.open({ now: () => 200 })
    const wallet = createWallet(shop, 3000), owned = ownedCars(shop, () => 100)
    const buy = () => buyCar(wallet, owned, 'saloon', paint)
    const issue = () => introSession(bay).giveKeys({ ...driver, starter })
    if (purchaseFirst) {
      // The sale lands between Mack checking the original ID and flushing the keys.
      const set = bay.set
      bay.set = (name, value) => {
        if (name === 'driver') assert.ok(buy().ok)
        set(name, value)
      }
      await issue()
    } else {
      // Mack hands over the keys between reserving the purchase and paying for it.
      let pending
      const add = owned.add
      owned.add = (model, paint) => { add(model, paint); pending = issue() }
      assert.ok(buy().ok)
      await pending
    }
    const restored = d.open(), cars = ownedCars(restored)
    assert.deepEqual(restored.get('money'), { balance: 1800, earned: 0, spent: 1200 })
    assert.deepEqual(cars.get('saloon')?.respray, paint)
    assert.ok(cars.get(starter))
    assert.equal(cars.list().length, starter === 'saloon' ? 1 : 2)
  }
})

test('a queued checkpoint cannot overtake completion or Skip, even with a faster clock', async () => {
  for (const end of [{ state: 'completed' }, { state: 'skipped', stage: 'id' }]) {
    const d = disk(), first = d.open({ now: () => 100 }), other = d.open({ now: () => 200 })
    const stale = introSession(other)
    other.set('intro', { state: 'unseen', bay: { stage: 'reveal' } })
    first.set('intro', end)
    first.flush()
    other.flush()
    assert.deepEqual(d.open().get('intro'), end)
    assert.equal(stale.resumeAt({ stage: 'starter', identity }), false)
    assert.equal(await stale.giveKeys(driver), false)
    assert.equal(stale.finish('done', () => assert.fail('stale landing')), false)
    assert.deepEqual(d.open().get('intro'), end)
    assert.equal(d.open().get('driver'), null)
    replayIntro(first)
    assert.equal(stale.finish('street'), false)
    assert.equal(stale.resumeAt({ stage: 'reveal' }), false)
    assert.deepEqual(d.open().get('intro'), { state: 'unseen', run: 1 })
    const next = introSession(first)
    assert.ok(await next.giveKeys(driver))
    assert.ok(next.finish('done'))
    assert.deepEqual(d.open().get('intro'), { state: 'completed', run: 1 })
  }
})

test('a tab loading the city cannot replay a finished game or take over an explicit replay', async () => {
  const d = disk(), loading = d.open(), playing = d.open()
  let left = 0
  const old = bindOpening(loading, true, () => { left++ })
  const session = bindOpening(playing, true, () => assert.fail('the current tab should stay in the game'))
  assert.ok(await session.giveKeys(driver))
  const bay = { stage: 'message', driver, respray: { colour: '#127c7a', finish: 2 } }
  session.resumeAt(bay)
  const again = d.open()
  bindOpening(again, true, () => assert.fail())
  assert.deepEqual(checkpoint(again), bay)
  assert.ok(session.finish('done'))
  assert.equal(old.current(), false)
  assert.equal(left, 1)
  bindOpening(loading, false, () => assert.fail())
  assert.equal(d.open().get('intro').state, 'completed')
  const replay = bindOpening(playing, true, () => assert.fail())
  assert.equal(await old.giveKeys(driver), false)
  assert.ok(replay.resumeAt({ stage: 'id' }))
  assert.deepEqual(d.open().get('intro'), { state: 'unseen', run: 1, bay: { stage: 'id' } })
})

test('a slower tab cannot roll an accepted install back to a pending message', async () => {
  const d = disk(), first = d.open({ now: () => 100 })
  const run = introSession(first)
  await run.giveKeys(driver)
  run.resumeAt({ stage: 'message', driver })
  const late = d.open({ now: () => 200 }), queued = d.open({ now: () => 300 })
  const older = introSession(late)
  queued.set('intro', { state: 'unseen', bay: { stage: 'message', driver } })
  const installed = { stage: 'handoff', driver }
  assert.equal(run.resumeAt(installed), 'kept')
  assert.equal(older.resumeAt({ stage: 'message', driver }), false)
  assert.equal(older.finish('message'), false)
  queued.flush()
  assert.deepEqual(checkpoint(d.open()), installed)
})

test('only the first of two live pickers seats a driver and issues an ID', async () => {
  const d = disk(), a = d.open(), b = d.open()
  let redirected = 0
  const mounts = []
  const first = introSession(a), second = introSession(b, () => redirected++)
  const other = { ...driver, name: 'Echo River', starter: 'valor_duelist' }
  const outcomes = await Promise.all([
    first.giveKeys(driver, () => { mounts.push(driver); return true }),
    second.giveKeys(other, () => { mounts.push(other); return true }),
  ])
  assert.deepEqual(outcomes, ['kept', false])
  assert.equal(redirected, 1)
  assert.deepEqual(mounts, [driver])
  assert.equal(second.resumeAt({ stage: 'id' }), false)
  assert.deepEqual(d.open().get('driver'), driver)
  assert.deepEqual(checkpoint(d.open()), { stage: 'keys', driver })
  assert.equal(JSON.parse(d.state.get(SAVE_KEY)).v, 2, 'a v1 tab must treat the new records as read-only')
})

test('a full store reports visit-only keys and install, and retries both on recovery', async () => {
  const d = disk(), save = d.open()
  const session = introSession(save)
  session.resumeAt({ stage: 'starter', identity })
  const set = d.state.set
  d.state.set = () => { throw new Error('no space') }
  assert.equal(await session.giveKeys(driver), 'this-visit')
  assert.equal(session.resumeAt({ stage: 'handoff', driver }), 'this-visit')
  assert.equal(d.open().get('driver'), null)
  assert.equal(checkpoint(d.open()).stage, 'starter')
  d.state.set = set
  assert.equal(session.finish('done'), 'kept')
  assert.deepEqual(d.open().get('driver'), driver)
  assert.equal(d.open().get('intro').state, 'completed')
})

test('older returning saves never enter the garage and new records do not replace a newer save', async () => {
  for (const old of [null, { state: 'skipped', stage: 'hide' }, { state: 'completed' }]) assert.ok(!playing(old))
  const d = disk()
  const future = JSON.stringify({ v: SAVE_VERSION + 1, records: {} })
  d.state.set(SAVE_KEY, future)
  const save = d.open()
  assert.equal(await introSession(save).giveKeys(driver), 'newer-save')
  assert.equal(save.state, 'newer-save')
  assert.equal(d.state.get(SAVE_KEY), future)
  assert.deepEqual(save.get('driver'), driver)
  const transient = openSave({ storage: null })
  assert.equal(await introSession(transient).giveKeys(driver), 'this-visit')
  assert.equal(transient.state, 'this-visit')
  assert.deepEqual(checkpoint(transient), { stage: 'keys', driver })
})
