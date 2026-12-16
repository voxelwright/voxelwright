// Every drivable model in Valet reaches the living body and fine paint through the real game.
import assert from 'node:assert/strict'
import { chrome, serve } from '../../../engine/test/kit.mjs'

// Measure the two visible alloy rims in the finished portrait. A high camera tilts the
// axle line across the frame. Orthographic projection makes the two rims equal in size.
function rimMeasurements(img) {
  const w = img.naturalWidth, h = img.naturalHeight
  const ctx = new OffscreenCanvas(w, h).getContext('2d')
  ctx.drawImage(img, 0, 0)
  const pixels = ctx.getImageData(0, 0, w, h).data
  const rims = [[0.07, 0.32], [0.38, 0.71]].map(([left, right]) => {
    let count = 0, sumX = 0, sumY = 0
    for (let y = Math.floor(h * 0.46); y < h * 0.87; y++) {
      for (let x = Math.floor(w * left); x < w * right; x++) {
        const i = 4 * (y * w + x), r = pixels[i], g = pixels[i + 1], b = pixels[i + 2]
        if (Math.min(r, g, b) <= 82 || Math.max(r, g, b) - Math.min(r, g, b) >= 12) continue
        count++
        sumX += x
        sumY += y
      }
    }
    return { count, x: sumX / count, y: sumY / count }
  })
  const [rear, front] = rims
  return { slope: (front.y - rear.y) / (front.x - rear.x), ratio: front.count / rear.count }
}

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
      const added = select.length === count + 1 && select.value === 'hoshi_wrt' && choice.respray === owned[1].respray
        && !select.querySelector('option[value="valor_duelist"]') && root.querySelector('.garage-model').textContent.includes((count + 1) + ' models')
      owned.pop()
      view.onTick(0)
      const removed = select.length === count && choice.model === select.value && !select.querySelector('option[value="hoshi_wrt"]')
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
    const fleet = {
      saloon: 'Marconi 3', paymo: 'Jäger T-Pose', patrol: 'Caliber Interceptor', suv: 'Richter K3',
      steiner: 'Steiner 990 Turbo', pious: 'Kensho Pious', polygon: 'Marconi Polygon',
      furia: 'Toro Furia', adler: 'Adler V8 GT', scooter: 'Delivery Scooter',
      kart: 'kart', coupe: 'sports coupe',
    }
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
      if (model === 'coupe' || model === 'kart') {
        const { slope, ratio } = await portrait.evaluate(rimMeasurements)
        assert.ok(slope > 0 && slope < 0.125 && ratio > 1.28, `${model} portrait: axle slope ${slope}, near/far rim area ${ratio}`)
      }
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
