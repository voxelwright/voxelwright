// Every drivable model in Valet reaches the living body and fine paint through the real game.
import assert from 'node:assert/strict'
import { chrome, serve } from './kit.mjs'

const server = await serve()
try {
  const browser = await chrome()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    await page.goto(server.url + '/city?people=0', { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => globalThis.engine?.phone, null, { timeout: 60000 })
    await page.evaluate(() => { globalThis.engine.first?.engage(); globalThis.engine.phone.openPhone() })
    await page.locator('[data-app-id="garage"]').click()
    const fleet = {
      saloon: 'Marconi 3', suv: 'Richter K3', hatch: 'blue saloon', paymo: 'PayMo',
      van: 'delivery van', truck: 'box truck', prius: 'Pious Hybrid', turbo: 'Apex Courier RS',
      kart: 'kart', coupe: 'sports coupe',
    }
    const menu = page.getByLabel('Model', { exact: true })
    assert.deepEqual(await menu.locator('option').evaluateAll(options => options.map(o => o.value).sort()), Object.keys(fleet).sort())
    for (const [index, [model, name]] of Object.entries(fleet).entries()) {
      const [color, paint] = index % 2 === 0 ? ['Blue', 180] : ['Green', 100]
      await menu.selectOption(model)
      await page.getByRole('radio', { name: color, exact: true }).check()
      const portrait = page.locator('.garage img')
      await portrait.evaluate(img => img.decode())
      assert.ok((await portrait.getAttribute('src')).endsWith(`/${model}-${color}.webp`))
      await page.locator('.garage').getByRole('button', { name: 'Request vehicle', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.garage output')?.value.includes('parked'))
      const bodies = await page.evaluate(names => globalThis.engine.alive.things.filter(t => t.alive && names.includes(t.name)).map(t => ({
        name: t.name, drive: t.controls, colors: Array.from(new Set(t.fine[0].cells)).map(k => k >> 8),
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
