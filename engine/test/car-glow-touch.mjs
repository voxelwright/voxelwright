// The populated city HUD must leave the Glow button reachable with the speedometer and minimap on screen.
import { start } from './kit.mjs'

const { city, check, finish } = await start()
try {
  const page = await city('fire=0&people=0&living=finecar&hour=22', { size: [390, 844], phone: true, dpr: 1 })
  await page.waitForFunction(() => globalThis.engine.alive.things.some(t => t.alive))
  await page.evaluate(() => {
    const { alive } = globalThis.engine
    alive.mount(alive.things.find(t => t.alive))
  })
  for (const [width, height] of [[390, 844], [844, 390]]) {
    await page.setViewportSize({ width, height })
    const trigger = page.locator('.drive-util [data-act="glow"]')
    await trigger.tap({ timeout: 10000 })
    const menu = page.locator('#glow-picker[open]')
    check(await menu.isVisible(), `Glow opens from the driving rail at ${width} × ${height}`)
    await menu.getByRole('switch', { name: /Underglow/ }).tap()
    await menu.getByRole('radio', { name: 'Bridge Orange' }).tap()
    await menu.getByRole('button', { name: /close/i }).tap()
    check(await menu.count() === 0, 'the menu gives touch control back to the car')
  }
} catch (error) { check(false, error.message) }
await finish('car-glow-touch')
