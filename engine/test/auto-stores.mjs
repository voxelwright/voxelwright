// The Auto Stores (#1088, release/v1-vision.md Pillar 10), without a world: where they are and what their signs say,
// buying with too little and enough money, the bought car kept across a reload, the free test drive, that every way out
// gives the screen back, the podium's Palm Split lights going up and coming down, a card with none of the podium's
// developer controls, the Buy button's note word for word, and where the car on show is parked. One check opens headless
// Chrome (no GPU, no world) to see that the card's Buy and Test Drive keys are whole inside it.
//
//   node test/auto-stores.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { AUTO_STORES, BUY_NOTE, DWELL_S, STORE_CARS, SWING_MOST, ZONE, autoStore, buyCar, onForecourt, ownedCars, storeAt, storeEye, storeKind, storeRemade } from '../page/auto-stores.ts'
import { AUTO_STORE_STYLE, autoStoreHtml, autoStoreUi } from '../page/auto-store-ui.ts'
import { autoStoresFeature, rigYaw } from '../page/features/auto-stores.ts'
import { GARAGES, isMechanic } from '../page/garages.ts'
import { headingOf } from '../page/homecoming.ts'
import { createAtmosphere } from '../page/main/atmosphere.ts'
import { STARTING_MONEY, createWallet } from '../page/money.ts'
import { openSave } from '../page/save.ts'
import { SHOWROOM_PRESET, showroomLight } from '../page/showroom-light.ts'
import { carModels, createCarSummon } from '../page/summon.ts'
import { skies } from '../page/weather.ts'
import { STUDIO_LIGHT_PRESETS, buildPresetState } from '../page/workbench-lights.ts'
import { compileBrandRules, loadRawPlaces } from '../sf/places.mjs'
import { CHROME, here, launchChrome, serve } from './kit.mjs'

const failures = []
const check = async (what, fn) => {
  try { await fn(); console.log(`  ok   ${what}`) } catch (err) { console.log(`  FAIL ${what}: ${err instanceof Error ? err.message : String(err)}`); failures.push(what) }
}
const settle = () => new Promise((r) => setTimeout(r, 0))

/** A browser's storage that outlives the page: each `open` is a fresh visit. */
function browser() {
  const map = new Map()
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, String(v)) }, removeItem: (k) => { map.delete(k) } }
  return { open: () => openSave({ storage }) }
}
const out = (s, metres, along = 0) => ({ x: s.x + s.nx * metres - s.nz * along, z: s.z + s.nz * metres + s.nx * along })
const [first] = AUTO_STORES

/* ── Where they are ── */

await check('a car at a store\'s kerb and a person at its door are at that store; the pavement and the next block are not', () => {
  for (const s of AUTO_STORES) {
    const kerb = out(s, 5), door = out(s, 1.5), pavement = out(s, ZONE.foot.out + 1), away = out(s, 30), by = out(s, 3, ZONE.drive.along + 1)
    assert.equal(storeAt(kerb.x, kerb.z, true)?.id, s.id)
    assert.equal(storeAt(door.x, door.z, false)?.id, s.id)
    assert.equal(storeAt(pavement.x, pavement.z, false), null)
    assert.equal(storeAt(away.x, away.z, true), null)
    assert.equal(storeAt(by.x, by.z, true), null)
  }
})
await check('street parking leaves each store\'s kerb clear for the showroom car, and no more than that', () => {
  for (const s of AUTO_STORES) {
    for (const along of [-12, -7, 0, 7, 12]) for (const metres of [3, 6, 9]) { const p = out(s, metres, along); assert.ok(onForecourt(p.x, p.z), `${s.id} ${metres} m out, ${along} m along`) }
    for (const p of [out(s, 5, 20), out(s, 5, -20), out(s, 18), out(s, -6)]) assert.equal(onForecourt(p.x, p.z), false)
  }
})
await check('no store shares its forecourt with a garage', () => {
  for (const s of AUTO_STORES) for (const g of GARAGES) assert.ok(Math.hypot(g.x - s.x, g.z - s.z) > 40, `${s.id} is beside ${g.id}`)
})
await check('each store stands at a real place in the city data, whose sign now carries the store\'s own name', () => {
  const rules = compileBrandRules(JSON.parse(readFileSync(join(here, 'sf/brands.json'), 'utf8')))
  const shops = loadRawPlaces().shops
  for (const s of AUTO_STORES) {
    const at = shops.filter((p) => p.a === s.address && Math.hypot(p.x - s.x, p.z - s.z) < 1)
    assert.ok(at.length, `no place at ${s.address}`)
    for (const p of at) assert.equal(rules.resolve(p).name, s.name)
    assert.equal(isMechanic({ n: 'AUTO STORE', fn: s.name, c: rules.resolve(at[0]).category }), false, `${s.name} would be read as a garage`)
  }
})
await check('the renamed signs are only those at the stores (an address that merely ends the same keeps its name)', () => {
  const rules = compileBrandRules(JSON.parse(readFileSync(join(here, 'sf/brands.json'), 'utf8')))
  const renamed = loadRawPlaces().shops.filter((p) => AUTO_STORES.some((s) => rules.resolve(p).name === s.name))
  for (const p of renamed) assert.ok(AUTO_STORES.some((s) => p.a === s.address && Math.hypot(p.x - s.x, p.z - s.z) < 45), `${p.a} was renamed`)
})
await check('the stores sell cars under the names the Valet has for them, none for free', () => {
  assert.equal(new Set(STORE_CARS.map((c) => c.model)).size, STORE_CARS.length)
  for (const c of STORE_CARS) {
    assert.equal(c.name, carModels[c.model])
    assert.ok(c.price > STARTING_MONEY, `${c.model} costs less than a new player holds`)
  }
})

/* ── Buying ── */

const TEAL = { colour: '#1f7f7a', finish: 1 }
await check('with too little money nothing is bought and nothing is taken', () => {
  const store = browser().open(), wallet = createWallet(store), owned = ownedCars(store)
  assert.deepEqual(buyCar(wallet, owned, 'saloon', TEAL), { ok: false, why: 'funds', short: 1200 - STARTING_MONEY })
  assert.equal(wallet.balance, STARTING_MONEY)
  assert.equal(owned.list().length, 0)
})
await check('with enough money the car is bought once, and it and the money survive a reload', () => {
  const b = browser(), store = b.open(), wallet = createWallet(store, 5000), owned = ownedCars(store, () => 42)
  assert.deepEqual(buyCar(wallet, owned, 'saloon', TEAL), { ok: true, price: 1200 })
  assert.equal(wallet.balance, 3800)
  assert.deepEqual(buyCar(wallet, owned, 'saloon', null), { ok: false, why: 'owned' })
  assert.equal(wallet.balance, 3800)
  assert.deepEqual(buyCar(wallet, owned, 'paymo', null), { ok: false, why: 'unknown' })
  const again = b.open()
  assert.deepEqual(ownedCars(again).list(), [{ model: 'saloon', bought: 42, respray: TEAL }])
  assert.equal(createWallet(again, 5000).balance, 3800)
})
await check('a second tab that has not heard of a purchase buys on top of it, not over it', () => {
  const b = browser(), seed = b.open()
  createWallet(seed, 5000).reset(5000)
  const one = b.open(), two = b.open() // Both opened before either buys; no storage event reaches the second.
  assert.equal(buyCar(createWallet(one), ownedCars(one), 'saloon', null).ok, true)
  assert.equal(buyCar(createWallet(two), ownedCars(two), 'suv', null).ok, true)
  const after = b.open()
  assert.deepEqual(ownedCars(after).list().map((c) => c.model).sort(), ['saloon', 'suv'])
  assert.equal(createWallet(after).balance, 5000 - 1200 - 2600)
})
await check('a car driven off the lot is saved as what it is, in its paint', () => {
  const b = browser(), store = b.open()
  for (const model of ['saloon', 'coupe', 'kart']) {
    store.set('car', { car: storeKind(model, TEAL), pose: { x: 1, y: 2, z: 3, yaw: 0 }, left: 5, realm: 'sf', release: null })
    store.flush()
    assert.deepEqual(b.open().get('car')?.car, storeKind(model, TEAL))
    assert.equal(storeRemade(model, TEAL).respray?.hex, TEAL.colour)
  }
})

/* ── A visit ── */

/** A store's world, faked: the player stands where `at` says; `cars` are made when `deliver` is called. */
function visit(o = {}) {
  const store = browser().open(), wallet = createWallet(store, o.money), owned = ownedCars(store)
  const w = { at: { ...out(first, 40), speed: 0, driving: true }, closed: null, entered: 0, released: 0, removed: [], driven: [], notices: [], views: [], pending: [], made: 0 }
  const s = autoStore({
    player: () => w.at,
    closedBecause: () => w.closed,
    enter: () => { w.entered++; return () => { w.released++ } },
    show: (_site, model, paint, old) => new Promise((resolve) => w.pending.push({ model, paint, old, resolve })),
    there: (car) => !car.gone,
    remove: (car) => { car.gone = true; w.removed.push(car) },
    drive: (car, model, paint) => w.driven.push({ car, model, paint }),
    notice: (t) => w.notices.push(t),
    render: (v) => w.views.push(v),
  }, wallet, owned)
  const deliver = async () => {
    const p = w.pending.shift()
    if (p.old) p.old.gone = true
    const car = { id: ++w.made, model: p.model }
    p.resolve(car)
    await settle()
    return car
  }
  const driveUp = (speed = 0) => {
    w.at = { ...out(first, 40), speed: 8, driving: true }
    s.tick(0.1)
    w.at = { ...out(first, 5), speed, driving: true }
    for (let t = 0; t <= DWELL_S + 0.2; t += 0.1) s.tick(0.1)
  }
  return { s, w, wallet, owned, deliver, driveUp }
}

await check('a store opens for a car that pulls up, not for one going past, nor for a player who starts at its door', () => {
  const v = visit()
  v.w.at = { ...out(first, 5), speed: 0, driving: true }
  for (let i = 0; i < 30; i++) v.s.tick(0.1)
  assert.equal(v.s.site, null)
  v.driveUp(12)
  assert.equal(v.s.site, null)
  v.driveUp(0)
  assert.equal(v.s.site?.id, first.id)
  assert.equal(v.w.entered, 1)
})
await check('a free test drive: the car is handed over, nothing is paid or owned, and the screen is given back', async () => {
  const v = visit()
  v.driveUp()
  assert.equal(v.s.testDrive(), false, 'there is no car yet')
  const car = await v.deliver()
  assert.equal(v.s.testDrive(), true)
  assert.deepEqual(v.w.driven, [{ car, model: 'saloon', paint: null }])
  assert.equal(car.gone, undefined)
  assert.equal(v.wallet.balance, STARTING_MONEY)
  assert.equal(v.wallet.spent, 0)
  assert.equal(v.owned.list().length, 0)
  assert.equal(v.w.released, 1)
  assert.equal(v.s.site, null)
  assert.equal(v.w.views.at(-1), null)
})
await check('it does not open again under the car as it pulls away, and does once the player has been away', () => {
  const v = visit()
  v.driveUp()
  v.s.leave()
  v.w.at = { ...out(first, 5), speed: 0, driving: true }
  for (let i = 0; i < 40; i++) v.s.tick(0.1)
  assert.equal(v.w.entered, 1)
  v.driveUp()
  assert.equal(v.w.entered, 2)
})
await check('leaving takes the car on show away, and one still on its way is let go when it arrives', async () => {
  const v = visit()
  v.driveUp()
  const car = await v.deliver()
  v.s.leave()
  assert.deepEqual(v.w.removed, [car])
  assert.equal(v.w.released, 1)
  v.driveUp()
  v.s.leave()
  const late = await v.deliver()
  assert.equal(late.gone, true)
  assert.equal(v.w.released, 2)
})
await check('colours picked while a car is on its way are made one at a time, ending on the last', async () => {
  const v = visit()
  v.driveUp()
  v.s.pick('adler')
  v.s.paint(TEAL)
  assert.equal(v.w.pending.length, 1)
  const one = await v.deliver()
  assert.equal(v.s.testDrive(), false, 'what is on show is not what is picked')
  assert.deepEqual([v.w.pending.length, v.w.pending[0].model, v.w.pending[0].paint, v.w.pending[0].old], [1, 'adler', TEAL, one])
  await v.deliver()
  assert.equal(v.s.view.loading, false)
  assert.equal(v.s.testDrive(), true)
})
await check('a car that could not be brought out is asked for again when it is picked again, in the same paint', async () => {
  const v = visit()
  v.driveUp()
  await v.deliver()
  v.s.pick('adler')
  await v.deliver()
  v.s.paint(TEAL)
  v.w.pending.shift().resolve(null)
  await settle()
  assert.equal(v.s.view.failed, true)
  v.s.pick('adler')
  assert.deepEqual(v.w.pending.map((p) => [p.model, p.paint]), [['adler', TEAL]])
  await v.deliver()
  assert.equal(v.s.view.failed, false)
  v.s.pick('adler')
  assert.equal(v.w.pending.length, 0, 'a car that is on show is not made again')
})
await check('Buy says what is still needed, or that the car is in the Valet', async () => {
  const poor = visit()
  poor.driveUp()
  await poor.deliver()
  assert.equal(poor.s.buy()?.ok, false)
  assert.match(poor.s.view.said, /You need \$1,125 more/)
  const rich = visit({ money: 2000 })
  rich.driveUp()
  await rich.deliver()
  assert.equal(rich.s.buy()?.ok, true)
  assert.match(rich.s.view.said, /in your Valet/)
  assert.equal(rich.s.view.owned, true)
  assert.equal(rich.s.view.balance, 800)
})
await check('a store stays shut with a reason, and shuts at once if one turns up', async () => {
  const v = visit()
  v.w.closed = 'The police are after you.'
  v.driveUp()
  assert.equal(v.s.site, null)
  assert.deepEqual(v.w.notices, ['The police are after you.'])
  v.w.closed = null
  v.driveUp()
  const car = await v.deliver()
  v.w.closed = 'The police are after you.'
  v.s.tick(0.1)
  assert.equal(v.s.site, null)
  assert.equal(v.w.released, 1)
  assert.equal(car.gone, true)
})

/* ── The lights ── */

/** The page's own sky (main/atmosphere.ts) over a march that only records what it is told: an afternoon with rain and fog. */
function sky() {
  const seen = { config: null, probes: 0 }
  const march = { light: () => {}, moon: null, rain: 0, tubeLights: { setConfig: (c) => { seen.config = c }, clear: () => { seen.config = null } }, invalidateEnvProbe: () => { seen.probes++ } }
  const atmos = createAtmosphere({ march, core: {}, query: new URLSearchParams(), resetTaa: () => {}, stageWorkbench: false, local: null, bayOn: false })
  atmos.setHour(14)
  march.rain = 0.6
  march.cloud = 0
  march.fog = 0.7
  const fog = { strength: 0.4 }
  return { seen, march, atmos, fog, light: showroomLight({ march, fog, sky: atmos, resetTaa: () => {} }) }
}
await check('the showroom is lit by the Car Podium\'s Palm Split preset, and everything is put back after', () => {
  assert.equal(STUDIO_LIGHT_PRESETS.find((p) => p.id === SHOWROOM_PRESET)?.label, 'Palm Split')
  const { seen, march, atmos, fog, light } = sky()
  const before = { hour: atmos.hour, sun: [...atmos.shown.sun], day: atmos.shown.day, grade: [...atmos.grade], moon: march.moon }
  light.on([100, 5, 200], 30)
  const preset = buildPresetState(SHOWROOM_PRESET)
  assert.equal(seen.config.tubes.length, preset.tubes.length)
  assert.equal(seen.config.darkBackdrop, preset.darkBackdrop)
  assert.deepEqual(seen.config.stageCenter, [100, 5, 200])
  assert.deepEqual([atmos.shown.day, march.rain, fog.strength, march.fog], [0, 0, 0, 0])
  const probes = seen.probes
  for (let i = 0; i < 100; i++) light.keep()
  assert.equal(seen.probes, probes, 'a still night is not made again every frame')
  atmos.setHour(12) // Something moved the sky on.
  light.keep()
  assert.equal(atmos.shown.day, 0)
  light.on([100, 5, 200], 30) // A second car: what was there before the first is still what comes back.
  light.off()
  assert.equal(seen.config, null)
  assert.deepEqual({ hour: atmos.hour, sun: [...atmos.shown.sun], day: atmos.shown.day, grade: [...atmos.grade], moon: march.moon }, before)
  assert.deepEqual([march.rain, fog.strength, march.fog], [0.6, 0.4, 0.7])
  assert.equal(light.up, false)
})
await check('weather that was coming in waits while the showroom is up, and finishes coming after', () => {
  const { march, atmos, light } = sky()
  march.rain = 0
  march.fog = 0
  const weather = skies(march, () => atmos.hour, (h) => atmos.setHour(h), () => 0)
  const run = (seconds) => { for (let i = 0; i < seconds * 10; i++) weather.step(0.1) }
  weather.set('rain')
  run(1)
  const partway = march.rain
  assert.ok(partway > 0 && partway < 1)
  light.on([100, 5, 200], 30)
  run(10)
  assert.equal(march.rain, 0, 'no rain falls in the showroom')
  light.off()
  assert.equal(march.rain, partway)
  run(10)
  assert.equal(march.rain, 1)
  assert.equal(weather.weather, 'rain')
})
await check('the eye stays on the street side of the car however far it is turned, and the lights face it', () => {
  for (const site of AUTO_STORES) {
    for (const swing of [-9, -SWING_MOST, 0, SWING_MOST, 9]) for (const tall of [false, true]) {
      const e = storeEye(site, [0, 0, 0], swing, tall)
      assert.ok(e.at[0] * site.nx + e.at[2] * site.nz > 15, `${site.id} swing ${swing}`)
    }
    for (const heading of [0, 1, 2.5, 4]) {
      const yaw = (rigYaw(site, heading) * Math.PI) / 180
      assert.ok(-Math.sin(yaw) * site.nx + Math.cos(yaw) * site.nz >= 0)
    }
  }
})

/* ── The card ── */

await check('the card has Buy, Test Drive and the paint picker, and none of the podium\'s developer controls', () => {
  const html = autoStoreHtml()
  for (const want of ['<button class="vx-button buy"', '<span class="vx-label">Buy</span></button>', '<button class="vx-button drive" type="button" data-vx-kind="main"><span class="vx-label">Test Drive</span></button>', 'paint-swatches', 'auto-store-finish', BUY_NOTE]) assert.ok(html.includes(want), want)
  assert.doesNotMatch(html, /type="range"|data-tab|<select|podium|optics|wireframe|exposure|branch|commit/i)
})
await check('showroom CSS hides world HUD overlays (#cues, #aim, #ask) and gives primary .vx-button keys crisp contrast', () => {
  const hideRule = AUTO_STORE_STYLE.match(/html\.auto-store-open\s+:is\(([^)]+)\)\s*\{([^}]+)\}/)
  assert.ok(hideRule, 'missing html.auto-store-open HUD suppression rule')
  const [, selectors, body] = hideRule
  for (const sel of ['#cues', '#aim', '#ask', '#realm', '#minimap', '#where', '[data-panel="drive-hud"]', '[data-panel="summon"]']) {
    assert.ok(selectors.includes(sel), `showroom HUD suppression is missing ${sel}`)
  }
  assert.match(body, /opacity:\s*0\s*!important/)
  assert.match(body, /visibility:\s*hidden\s*!important/)
  assert.match(body, /pointer-events:\s*none\s*!important/)
  assert.match(AUTO_STORE_STYLE, /#auto-store\s+\.keys\s+\.vx-button\[aria-disabled="true"\]\s*\{[^}]*--_on:\s*var\(--vx-ink/)
  assert.doesNotMatch(AUTO_STORE_STYLE, /#auto-store\s+\[aria-disabled="true"\]\s*\{\s*opacity:\s*0\.6/)
})
await check('showroom UI toggles auto-store-open cleanly and preserves .vx-canvas inside Buy and Test Drive on label updates', () => {
  const makeEl = (tag) => {
    const attrs = new Map()
    const classes = new Set()
    const children = []
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      innerHTML: '',
      checked: false,
      value: '',
      open: false,
      hidden: false,
      children,
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      toggleAttribute: (k, force) => { if (force === false) attrs.delete(k); else attrs.set(k, '') },
      addEventListener() {},
      append: (...nodes) => children.push(...nodes),
      remove() {},
      focus() {},
      showModal() { el.open = true },
      close() { el.open = false },
      querySelector(sel) { return el._query?.(sel) ?? null },
      querySelectorAll(sel) { return el._queryAll?.(sel) ?? [] },
    }
    return el
  }
  const makeButton = (cls, labelText) => {
    const btn = makeEl('button')
    btn.classList.add('vx-button', cls)
    const canvas = makeEl('canvas')
    canvas.classList.add('vx-canvas')
    const label = makeEl('span')
    label.classList.add('vx-label')
    label.textContent = labelText
    btn.append(canvas, label)
    // Simulate real DOM behavior: writing btn.textContent wipes all children including .vx-canvas.
    let rawText = labelText
    Object.defineProperty(btn, 'textContent', {
      get: () => rawText,
      set(v) { rawText = String(v); btn.children.length = 0 },
    })
    btn._query = (sel) => (sel === ':scope > .vx-label' ? btn.children.find((c) => c.classList.contains('vx-label')) ?? null : null)
    return { btn, canvas, label }
  }
  const nameEl = makeEl('h2'), whereEl = makeEl('p'), moneyEl = makeEl('b'), saidEl = makeEl('p')
  const buy = makeButton('buy', 'Buy'), drive = makeButton('drive', 'Test Drive')
  const leave = makeButton('leave', 'Leave'), turnL = makeButton('turn-left', '⟲'), turnR = makeButton('turn-right', '⟳')
  const paintBox = makeEl('div'), well = makeEl('input'), paintName = makeEl('span'), paintReset = makeButton('paint-reset', 'Factory colour')
  paintBox._query = (sel) => ({ 'input.paint': well, '.paint-name': paintName, '.paint-reset': paintReset.btn }[sel] ?? null)
  paintBox._queryAll = () => []
  const modelRadio = makeEl('input')
  modelRadio.value = 'saloon'
  let dialogRef = null
  const docEl = makeEl('html')
  const fakeDoc = {
    documentElement: docEl,
    head: makeEl('head'),
    body: makeEl('body'),
    pointerLockElement: null,
    createElement(tag) {
      const el = makeEl(tag)
      if (tag === 'dialog') {
        dialogRef = el
        el._query = (sel) => ({
          '.name': nameEl, '.where': whereEl, '.balance b': moneyEl, '.said': saidEl,
          '.buy': buy.btn, '.drive': drive.btn, '.leave': leave.btn,
          '.turn-left': turnL.btn, '.turn-right': turnR.btn, '.paint-box': paintBox,
        }[sel] ?? null)
        el._queryAll = (sel) => (sel === 'input[name="auto-store-model"]' ? [modelRadio] : [])
      }
      return el
    },
  }
  const ui = autoStoreUi({ pick() {}, paint() {}, buy() {}, testDrive() {}, leave() {}, turn() {} }, fakeDoc)
  try {
    assert.equal(docEl.classList.contains('auto-store-open'), false)
    ui.show({ site: first, model: 'saloon', paint: null, price: 1200, balance: 75, owned: false, loading: true, failed: false, said: '' })
    assert.equal(docEl.classList.contains('auto-store-open'), true, 'opening showroom adds auto-store-open')
    assert.equal(dialogRef.open, true)
    assert.equal(buy.label.textContent, 'Buy · $1,200')
    assert.equal(buy.btn.getAttribute('aria-disabled'), 'true')
    assert.equal(drive.label.textContent, 'Bringing it out…')
    assert.ok(buy.btn.children.includes(buy.canvas), 'Buy kept its .vx-canvas intact after label update')
    assert.ok(drive.btn.children.includes(drive.canvas), 'Test Drive kept its .vx-canvas intact after label update')

    ui.show({ site: first, model: 'saloon', paint: TEAL, price: 1200, balance: 5000, owned: true, loading: false, failed: false, said: 'Owned' })
    assert.equal(buy.label.textContent, 'Owned')
    assert.equal(drive.label.textContent, 'Test Drive')
    assert.equal(drive.btn.getAttribute('aria-disabled'), 'false')
    assert.ok(buy.btn.children.includes(buy.canvas), 'Buy still has .vx-canvas after second update')
    assert.ok(drive.btn.children.includes(drive.canvas), 'Test Drive still has .vx-canvas after second update')

    ui.show(null)
    assert.equal(docEl.classList.contains('auto-store-open'), false, 'closing showroom removes auto-store-open so HUD overlays restore')
    assert.equal(dialogRef.open, false)
  } finally {
    ui.destroy()
  }
})
await check('the Buy button\'s note is the owner\'s words', () => {
  const vision = readFileSync(join(here, '..', 'release/v1-vision.md'), 'utf8')
  const said = vision.match(/Buy button hover note:\*\*\s*\*"([^"]+)"\*/)?.[1]
  assert.ok(said, 'release/v1-vision.md no longer gives the note')
  assert.equal(BUY_NOTE, said)
})

/* ── In the world ── */

/** summon.ts over flat open street, with `things` already standing in it. */
function street(things = []) {
  const placed = [], gone = []
  const alive = {
    things, riding: null,
    where: (t) => t.at ? { at: t.at } : null,
    spawn: async () => { const t = { alive: true, motor: { front: 0, feet: [] } }; things.push(t); return t },
    place: (t, at) => { t.at = at; placed.push(at) },
    vanish: (t) => { t.alive = false; gone.push(t) },
  }
  const summon = createCarSummon({
    land: { ground_at: () => 0, feet_at: () => 0, top_at: () => 6, world_kind: () => 0 },
    alive, hud: { notice: () => () => {} },
    origin: () => ({ x: 0, z: 0, yaw: 0 }), street: () => null,
    loadFleetCar: async () => ({ name: 'car', size: [45, 15, 20], cells: new Int32Array(45 * 15 * 20), controls: 'drive' }),
  })
  return { summon, alive, placed, gone }
}
await check('the car on show is parked along the store\'s front, broadside, clear of the car the player came in', async () => {
  const site = first, front = { x: 1000, z: 2000, nx: site.nx, nz: site.nz }
  const empty = street()
  const shown = await empty.summon.showcase({ model: 'saloon' }, front)
  const from = (at) => ({ out: (at.x - front.x) * front.nx + (at.z - front.z) * front.nz, along: (at.z - front.z) * front.nx - (at.x - front.x) * front.nz })
  assert.ok(from(shown.at).out >= 20 && from(shown.at).out <= 95, `out ${from(shown.at).out}`)
  assert.ok(Math.abs(from(shown.at).along) < 2)
  const h = headingOf(shown.at.yaw)
  assert.ok(Math.abs(Math.cos(h) * front.nx + Math.sin(h) * front.nz) < 0.05, 'the car is not broadside to the front')
  assert.equal(empty.summon.car, null, 'a car on show is not yet the player\'s')
  // The player's own kept car stands where the showroom car would.
  const world = street()
  const own = (await world.summon.showcase({ model: 'saloon' }, front)).thing
  world.summon.adopt(own)
  const next = await world.summon.showcase({ model: 'saloon' }, front)
  assert.ok(Math.hypot(next.thing.at[0] - own.at[0], next.thing.at[2] - own.at[2]) >= 50, 'the two cars are in each other')
  assert.equal(own.alive, true)
  world.summon.adopt(next.thing)
  assert.equal(own.alive, false, 'one car is kept')
  assert.equal(world.summon.car, next.thing)
})
await check('picking another paint on the car on show does not cancel the Valet car on its way', async () => {
  const world = street()
  const shown = await world.summon.showcase({ model: 'saloon' }, { x: 1000, z: 2000, nx: first.nx, nz: first.nz })
  const coming = world.summon.summon({ model: 'saloon' })
  const repainted = await world.summon.remake({ model: 'saloon' }, shown.at, shown.thing, () => world.alive.vanish(shown.thing), true)
  const delivered = await coming
  assert.ok(repainted?.alive, 'the repainted car did not arrive')
  assert.ok(delivered?.alive, 'the Valet car was dropped')
  assert.equal(world.summon.car, delivered, 'the car on show took the Valet car\'s place')
})
await check('in the world: the keys and the car are held while the store is open, and all given back on the way out', async () => {
  const log = []
  let card = null, eye = { at: [1, 2, 3], yaw: 0.5, pitch: -0.1 }, fov = 70, shot = null, at = { ...out(first, 40), speed: 8, driving: true }, lit = false
  const mine = { alive: true }, shownCar = { alive: true }
  autoStoresFeature.init({
    input: { push: () => { log.push('keys taken'); return () => log.push('keys back') } },
    player: () => at, closedBecause: () => null, riding: () => mine,
    hold: (on) => log.push(on ? 'held' : 'let go'),
    cars: { showcase: async () => ({ thing: shownCar, at: { x: 10, y: 0, z: 20, yaw: 0 } }), remake: async () => null, adopt: () => log.push('adopted') },
    there: (c) => c.alive, remove: () => log.push('removed'),
    drive: (car, kind) => log.push(`driving ${kind.from} ${kind.model}${car === shownCar ? '' : ' (wrong car)'}`),
    notice: () => {},
    light: { on: () => { lit = true }, keep: () => {}, off: () => { lit = false }, up: false },
    shot: (by) => { shot = by }, eye: () => eye, setEye: (a, yaw, pitch) => { eye = { at: [...a], yaw, pitch } },
    fov: () => fov, setFov: (v) => { fov = v }, tall: () => false,
    wallet: createWallet(browser().open()), owned: ownedCars(browser().open()),
    ui: (needs) => { card = needs; return { show: () => {}, destroy: () => {} } },
  })
  try {
    autoStoresFeature.onTick(0.1)
    at = { ...out(first, 5), speed: 0, driving: true }
    for (let i = 0; i < 12; i++) autoStoresFeature.onTick(0.1)
    await settle()
    assert.equal(autoStoresFeature.open, true)
    assert.equal(lit, true)
    for (let i = 0; i < 20; i++) shot.after(0.1)
    assert.notDeepEqual(eye.at, [1, 2, 3])
    card.testDrive()
    assert.deepEqual(log, ['keys taken', 'held', 'keys back', 'let go', 'driving street saloon', 'adopted'])
    assert.deepEqual([autoStoresFeature.open, lit, shot, fov, eye.at], [false, false, null, 70, [1, 2, 3]])
    assert.equal(autoStoresFeature.markers().length, AUTO_STORES.length)
  } finally {
    autoStoresFeature.destroy()
  }
})

await check('a car that arrives after its visit ended does not light the next visit to the same store', async () => {
  let at = { ...out(first, 40), speed: 0, driving: false }, card = null
  const asked = [], lit = [], removed = []
  autoStoresFeature.init({
    input: { push: () => () => {} },
    player: () => at, closedBecause: () => null, riding: () => null, hold: () => {},
    cars: { showcase: () => new Promise((resolve) => asked.push(resolve)), remake: async () => null, adopt: () => {} },
    there: (c) => c.alive, remove: (c) => removed.push(c), drive: () => {}, notice: () => {},
    light: { on: (floor) => lit.push(floor[0]), keep: () => {}, off: () => {}, up: false },
    shot: () => {}, eye: () => ({ at: [1, 2, 3], yaw: 0, pitch: 0 }), setEye: () => {}, fov: () => 70, setFov: () => {}, tall: () => false,
    wallet: createWallet(browser().open()), owned: ownedCars(browser().open()),
    ui: (needs) => { card = needs; return { show: () => {}, destroy: () => {} } },
  })
  const walkUp = () => {
    at = { ...out(first, 40), speed: 0, driving: false }
    autoStoresFeature.onTick(0.1)
    at = { ...out(first, 1.5), speed: 0, driving: false }
    for (let i = 0; i < 12; i++) autoStoresFeature.onTick(0.1)
  }
  try {
    walkUp()
    card.leave()
    walkUp()
    assert.equal(asked.length, 2)
    const late = { alive: true }
    asked[0]({ thing: late, at: { x: 111, y: 0, z: 0, yaw: 0 } })
    await settle()
    assert.deepEqual([lit, removed], [[], [late]])
    asked[1]({ thing: { alive: true }, at: { x: 222, y: 0, z: 0, yaw: 0 } })
    await settle()
    assert.deepEqual(lit, [222])
  } finally {
    autoStoresFeature.destroy()
  }
})
await check('taking the wheel leaves walking for the mount to suspend, so getting out walks again', () => {
  // living-wiring.ts `ridden(true)` notes whether the player was afoot and stops them itself; stopping them first loses that.
  const src = readFileSync(join(here, 'page/main/play-features.ts'), 'utf8')
  const drive = src.match(/drive: \(car, kind\) => \{\n([\s\S]*?)\n        \},/)?.[1]
  assert.ok(drive?.includes('alive.mount(car)'), 'the Auto Store drive handler was not found')
  assert.doesNotMatch(drive, /me\.walk\(/)
})

/* ── The card as a browser lays it out ── */

await check('Buy and Test Drive stay whole inside the card, whatever they say, on a desk and on a phone', async () => {
  // Real layout in headless Chrome (no GPU, no world): the real card over the kit's real stylesheet and key font.
  // At 1280×720 the two keys were 360 px side by side in a 308 px card, and "Test Drive" ran off the screen.
  const harness = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit/voxelmorphism.css"></head><body><script type="module">'
    + "import { autoStoreUi } from '/page/auto-store-ui.ts'; const no = () => {}; window.__ui = autoStoreUi({ pick: no, paint: no, buy: no, testDrive: no, leave: no, turn: no })"
    + '</script></body></html>'
  const dearest = STORE_CARS.reduce((a, b) => (b.price > a.price ? b : a))
  const says = [
    ['Buy and Test Drive', { model: 'saloon', price: 1200 }],
    ['the dearest car, still coming out', { model: dearest.model, price: dearest.price, loading: true }],
    ['owned, and no car', { model: 'saloon', price: 1200, owned: true, failed: true }],
  ]
  const sizes = [
    ['1280×720', { viewport: { width: 1280, height: 720 } }],
    ['660×720', { viewport: { width: 660, height: 720 } }],
    ['390×844 touch', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
    ['320×640 touch', { viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true }],
  ]
  const server = await serve()
  let chrome = null
  const wrong = []
  try {
    chrome = await launchChrome({ ...CHROME, headless: true, args: ['--disable-gpu'] })
    for (const [size, options] of sizes) {
      const context = await chrome.newContext(options), page = await context.newPage()
      // serve.mjs hands out no stylesheets or fonts: the kit's come from the tree.
      await page.route(/\/kit\/(voxelmorphism\.css|fonts\/.+\.woff2)$/, (route) => {
        const file = new URL(route.request().url()).pathname.slice(1)
        return route.fulfill({ status: 200, contentType: file.endsWith('.css') ? 'text/css' : 'font/woff2', body: readFileSync(join(here, file)) })
      })
      await page.route('**/__auto-store-card__', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: harness }))
      await page.goto(`${server.url}/__auto-store-card__`)
      await page.waitForFunction(() => window.__ui && [...document.styleSheets].some((s) => s.href?.endsWith('voxelmorphism.css')))
      assert.ok(await page.evaluate(async () => (await document.fonts.load('20px "Vox Text"')).length), 'the key font did not load, so the widths would not be the game\'s')
      for (const [what, view] of says) {
        await page.evaluate((v) => window.__ui.show({ site: { name: 'Palm Split Motors', street: 'Van Ness Avenue' }, balance: 500, paint: null, owned: false, loading: false, failed: false, said: '', ...v }), view)
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
        const found = await page.evaluate(() => {
          const bad = [], card = document.querySelector('#auto-store .card'), c = card.getBoundingClientRect()
          const left = c.left + card.clientLeft, right = left + card.clientWidth
          const within = (r, l, rt) => r.left >= l - 0.5 && r.right <= rt + 0.5
          if (!within(c, 0, innerWidth)) bad.push(`the card spans ${c.left.toFixed(0)}..${c.right.toFixed(0)} of ${innerWidth}`)
          // (The kit's canvases reach past their parts, so the card must cut them; the keys themselves are measured below.)
          if (card.scrollWidth > card.clientWidth && !['hidden', 'clip'].includes(getComputedStyle(card).overflowX)) bad.push(`the card scrolls sideways (${card.scrollWidth} in ${card.clientWidth})`)
          const keys = card.querySelector('.keys').getBoundingClientRect()
          if (!within(keys, left, right)) bad.push(`.keys ends at ${keys.right.toFixed(0)}, the card at ${right.toFixed(0)}`)
          for (const button of card.querySelectorAll('.keys button')) {
            const b = button.getBoundingClientRect(), label = button.querySelector('.vx-label'), l = label.getBoundingClientRect(), said = label.textContent
            if (!within(b, left, right)) bad.push(`"${said}" key spans ${b.left.toFixed(0)}..${b.right.toFixed(0)}, the card ${left.toFixed(0)}..${right.toFixed(0)}`)
            if (!within(l, b.left, b.right) || label.scrollWidth > label.clientWidth + 1) bad.push(`"${said}" (${l.width.toFixed(0)} px) does not fit its key (${b.width.toFixed(0)} px)`)
          }
          return bad
        })
        for (const f of found) wrong.push(`${size}, ${what}: ${f}`)
      }
      await context.close()
    }
  } finally {
    await chrome?.close()
    server.stop()
  }
  assert.deepEqual(wrong, [])
})

if (failures.length) { console.error(`\nauto-stores: ${failures.length} FAILED`); process.exit(1) }
console.log('\nauto-stores: all checks passed')
process.exit(0)
