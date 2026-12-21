// Pass a packaged podium URL, as for podium-visit.mjs.
import assert from 'node:assert/strict'
import { launchChrome } from './kit.mjs'

const url = process.argv[2]
if (!url) throw new Error('Pass the URL of the built podium folder')
const browser = await launchChrome()
try {
  for (const [width, height, touch] of [[390, 844, true], [1280, 800, false]]) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: touch })
    page.setDefaultTimeout(90000)
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    const gear = page.getByRole('button', { name: 'Open the inspector', exact: true })
    const panel = page.getByRole('complementary', { name: 'Car Podium' })
    const canvas = page.locator('body > canvas').first()
    await gear.waitFor()
    await page.locator('#podium-load').waitFor({ state: 'detached' })
    assert.ok(await panel.isHidden())
    const key = await gear.boundingBox()
    assert.ok(key.width >= 44 && key.width <= 54 && key.height >= 44 && key.height <= 54)
    const full = await canvas.boundingBox()
    assert.deepEqual([full.width, full.height], [width, height])
    if (touch) await gear.tap()
    else await gear.press('Enter')
    const close = panel.getByRole('button', { name: 'Collapse the inspector' })
    assert.ok(await close.evaluate(el => el === document.activeElement))
    const open = await canvas.boundingBox()
    const box = await panel.boundingBox()
    if (await page.locator('html[data-vx-hwui="1"]').count()) {
      // The phone's canvas reaches above the window, its middle in the middle of what the shelf leaves clear (#2324).
      if (touch) {
        assert.ok(Math.abs(open.y + open.height - height) < 1 && open.width === width)
        // One jump, drawn at the new shape at once: the old picture is never held stretched.
        await page.waitForTimeout(700)
        const shelf = await panel.boundingBox()
        assert.ok(Math.abs(open.y + open.height / 2 - shelf.y / 2) < 8, 'the picture is centred above the shelf')
        const drawn = await canvas.evaluate(el => el.width / el.height)
        assert.ok(Math.abs(drawn / (open.width / open.height) - 1) < 0.01, 'the picture has the shape of its canvas')
      } else assert.deepEqual(open, full)
      await page.locator('#podium-panel[data-vx-gpu="1"]').waitFor()
    } else assert.ok(touch ? open.height <= box.y : open.width <= box.x)
    const graphics = panel.getByRole('tab', { name: 'Optics' })
    if (touch) await graphics.tap()
    else await graphics.press('Space')
    await panel.getByRole('combobox', { name: 'Quality', exact: true }).waitFor({ state: 'visible', timeout: 7000 })
    if (touch) await close.tap()
    else await page.keyboard.press('Escape')
    assert.ok(await panel.isHidden())
    assert.ok(await gear.evaluate(el => el === document.activeElement))
    assert.deepEqual(await canvas.boundingBox(), full)
    console.log(`podium controls: ${width}×${height}, ${key.width}×${key.height} gear, full canvas and ${touch ? 'touch' : 'keyboard'} settings passed`)
    await page.close()
  }
} finally {
  await browser.close()
}
