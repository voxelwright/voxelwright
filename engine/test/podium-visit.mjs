// Exercise a packaged podium with a real car on a WebGPU host. Pass the URL of its build folder.
import assert from 'node:assert/strict'
import { launchChrome } from './kit.mjs'

const url = process.argv[2]
if (!url) throw new Error('Pass the URL of the built podium folder')
const browser = await launchChrome()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(90000)
  let allowMesh
  const release = new Promise(resolve => { allowMesh = resolve })
  await page.route('**/*.hms', async route => { await release; await route.continue() })
  const meshRequest = page.waitForRequest(request => request.url().endsWith('.hms'))
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await meshRequest
  assert.ok(await page.getByText('Loading the car…').isVisible())
  allowMesh()
  await page.locator('#podium-load').waitFor({ state: 'detached' })
  const initial = await page.evaluate(() => ({
    light: engine.workbench.getLighting().preset,
    mode: engine.upscaler.mode,
    preset: engine.upscaler.preset,
    scale: engine.scale,
    asset: engine.workbench.status().asset,
  }))
  assert.equal(initial.light, 'nfs-neon')
  assert.deepEqual([initial.mode, initial.preset, initial.scale], ['tsr', 'quality', 0.67])
  assert.equal(initial.asset.heroMesh.status, 'ready')
  assert.equal(await page.locator('.free-camera').isChecked(), false)
  const variants = page.locator('input[name="podium-variant"]')
  await variants.nth(1).evaluate(input => input.click())
  const changed = await page.evaluate(() => engine.workbench.status().asset)
  assert.equal(changed.variant, 1)
  assert.equal(changed.thingId, initial.asset.thingId)
  assert.deepEqual(changed.heroMesh.instances.map(x => x.generation), initial.asset.heroMesh.instances.map(x => x.generation))
  await page.locator('.rt-trig').click()
  await page.locator('#radio-picker[open]').waitFor()
  await page.waitForFunction(() => document.querySelector('.rt-trig').classList.contains('playing'))
  assert.match(await page.locator('.rt-trig').getAttribute('aria-label'), /Bay Drive FM/)
  await page.route('**/car/**/*.json', route => route.fulfill({ status: 503, body: 'Unavailable' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('link', { name: 'Reload the podium' }).waitFor()
  console.log('podium visit: loading, first hero frame, light and graphics defaults, in-place paint, Bay Drive FM and failed car load passed')
} finally {
  await browser.close()
}
