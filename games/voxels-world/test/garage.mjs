// Every drivable model in Valet reaches the living body and fine paint through the real game.
import assert from 'node:assert/strict'
import { carModels } from '../../../engine/page/summon.ts'
import { chrome, serve } from '../../../engine/test/kit.mjs'

const server = await serve()
try {
  const browser = await chrome()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.goto(server.url + '/city?people=0', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => globalThis.engine?.phone, null, { timeout: 60000 })
    await page.evaluate(() => { globalThis.engine.first?.engage(); globalThis.engine.phone.openPhone() })
    // Exercise the real Valet controls with a request kept pending until
    // every selection input has been tried, then reset an unclaimed prize.
    const locks = await page.evaluate(async () => {
      const { createGarageApp, SEA_GLASS } = await import('/games/voxels-world/places/sf/garage.ts')
      const { starterCar } = await import('/page/driver.ts')
      const root = document.createElement('form')
      document.body.append(root) // Native radio changes require a connected control.
      const choice = { model: 'furia', color: 'Blue' }
      const prizes = { clean: 1, rep: 5, bronze: true }
      const owned = [{ model: 'saloon', respray: { ...SEA_GLASS }, bought: 1 }]
      let finish
      const pending = new Promise(resolve => { finish = resolve })
      const app = createGarageApp(choice, () => pending, () => null, () => owned, prizes)
      const view = app.mount(root, { sfx() {} })
      const select = root.querySelector('select'), bronze = root.querySelector('.garage-rims input')
      const row = () => root.querySelector('.garage-shelf button')
      const get = root.querySelector('.garage-call')
      root.querySelector('[aria-label="Sea Glass pearl"]').click()
      const selected = choice.respray === SEA_GLASS
      get.click()
      prizes.rep++
      view.onTick(0)
      row().click()
      bronze.click()
      const locked = select.disabled && bronze.disabled && row().disabled && choice.model === 'furia' && !choice.rims
      finish(true)
      await pending
      const unlocked = !select.disabled && !bronze.disabled && !row().disabled
      prizes.clean = 0
      view.onTick(0)
      const cleared = !choice.respray
      row().click()
      const boughtPaint = choice.respray === owned[0].respray
      const count = select.length
      owned.push({ model: 'hoshi_wrt', respray: { colour: '#1851db', finish: 1 }, bought: 2 })
      view.onShow()
      view.onTick(0)
      root.querySelectorAll('.garage-shelf button')[1]?.click()
      // Every model is in the Valet, so a car won or lost changes whose paint is on show and not the list.
      const added = select.length === count && select.value === 'hoshi_wrt' && choice.respray === owned[1].respray
        && root.querySelector('.garage-model').textContent.includes(count + ' models')
      owned.pop()
      view.onTick(0)
      const removed = select.length === count && choice.model === select.value && !!select.querySelector('option[value="hoshi_wrt"]')
      root.remove()
      const gift = starterCar('saloon')
      createGarageApp(gift, () => pending, () => null, () => owned).mount(document.createElement('div'), { sfx() {} })
      const service = { colour: '#127c7a', finish: 2 }
      const painted = starterCar('saloon', service)
      createGarageApp(painted, () => pending, () => null, () => owned).mount(document.createElement('div'), { sfx() {} })
      return [selected, locked, unlocked, cleared, boughtPaint, added, removed, gift.respray === owned[0].respray, painted.respray === service]
    })
    assert.deepEqual(locks, Array(9).fill(true), 'lock Valet controls, respect paid and serviced paint and refresh the mounted fleet')
    await page.locator('[data-app-id="garage"]').click()
    // `/city` has no meshes, so it makes the kart and the coupe itself, under their own names.
    const fleet = { ...carModels, kart: 'kart', coupe: 'sports coupe' }
    const menu = page.getByLabel('Model', { exact: true })
    assert.deepEqual(await menu.locator('option').evaluateAll(options => options.map(o => o.value).sort()), Object.keys(fleet).sort())
    for (const [index, [model, name]] of Object.entries(fleet).entries()) {
      const [color, paint] = index % 2 === 0 ? ['Blue', 180] : ['Green', 100]
      await menu.selectOption(model)
      await page.getByRole('radio', { name: color, exact: true }).check()
      const freeVisible = await page.locator('.garage-free').isVisible()
      assert.equal(freeVisible, model === 'scooter', `${model}: free badge visibility should be ${model === 'scooter'} (got ${freeVisible})`)
      const portrait = page.locator('.garage-portrait')
      await portrait.evaluate(img => img.decode())
      assert.ok((await portrait.getAttribute('src')).endsWith(`/${model}-${color}.webp`))
      await page.locator('.garage').getByRole('button', { name: 'Request vehicle', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.garage output')?.value.includes('parked'))
      const bodies = await page.evaluate(names => globalThis.engine.alive.things.filter(t => t.alive && names.includes(t.name)).map(t => ({
        name: t.name, drive: t.controls, colors: Array.from(new Set(t.fine?.[0]?.cells ?? t.cells)).map(k => k >> 8),
      })), Object.values(fleet))
      assert.equal(bodies.length, 1)
      assert.equal(bodies[0].name, name)
      assert.equal(bodies[0].drive, 'drive')
      assert.ok(bodies[0].colors.includes(paint))
      console.log('Delivered', color, name)
      await page.waitForTimeout(550)
    }
  } finally { await browser.close() }
} finally { server.stop() }
