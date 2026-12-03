// Both phone choices reach the street worker, living body and fine paint through the real game.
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
    for (const [model, color, name, paint] of [['kart', 'Blue', 'kart', 180], ['coupe', 'Green', 'sports coupe', 100]]) {
      await page.getByLabel('Model', { exact: true }).selectOption(model)
      await page.getByRole('radio', { name: color, exact: true }).check()
      await page.locator('.garage').getByRole('button', { name: 'Request vehicle', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.garage output')?.value.includes('parked'))
      const bodies = await page.evaluate(() => globalThis.engine.alive.things.filter(t => t.alive && ['kart', 'sports coupe'].includes(t.name)).map(t => ({
        name: t.name, drive: t.controls, colors: Array.from(new Set(t.fine[0].cells)).map(k => k >> 8),
      })))
      assert.equal(bodies.length, 1)
      assert.equal(bodies[0].name, name)
      assert.equal(bodies[0].drive, 'drive')
      assert.ok(bodies[0].colors.includes(paint))
      console.log('Delivered', color, name)
      await page.waitForTimeout(550)
    }
  } finally { await browser.close() }
} finally { server.stop() }
