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
  await page.getByRole('button', { name: 'Podium settings' }).click()
  const variants = page.locator('input[name="podium-variant"]')
  await variants.nth(1).evaluate(input => input.click())
  const changed = await page.evaluate(() => engine.workbench.status().asset)
  assert.equal(changed.variant, 1)
  assert.equal(changed.thingId, initial.asset.thingId)
  assert.deepEqual(changed.heroMesh.instances.map(x => x.generation), initial.asset.heroMesh.instances.map(x => x.generation))
  const models = page.locator('.model')
  if (await models.count()) {
    const choices = await models.locator('option').evaluateAll(options => options.map(option => option.value))
    const original = await models.inputValue()
    const token = await page.evaluateHandle(() => document)
    const missed = []
    await page.route('**/car/**', route => { missed.push(route.request().url()); return route.abort() })
    for (const car of [...choices.filter(value => value !== original), original]) {
      await models.selectOption(car)
      await page.waitForFunction(car => {
        const asset = engine.workbench.status().asset
        return engine.podium.record.car === car && asset.heroMesh.status === 'ready' && Math.abs(asset.origin[0]) < 40
      }, car)
      assert.equal(await token.evaluate(doc => doc === document), true)
      assert.equal(await page.locator('#podium-load').count(), 0)
    }
    assert.deepEqual(missed, [])
    await page.unroute('**/car/**')
    const returned = await page.evaluate(() => engine.workbench.status().asset)
    assert.deepEqual([returned.thingId, returned.variant], [initial.asset.thingId, 1])
    console.log(`podium lineup: switched through ${choices.length} prepared models with zero car requests`)
  }
  await page.getByRole('button', { name: 'Close podium settings' }).click()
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
