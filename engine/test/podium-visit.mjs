// Exercise a packaged podium with real cars on a WebGPU host. Pass the URL of its build folder, and a folder to keep a
// picture of each car in: `node test/podium-visit.mjs <url> [pictures]`.
import assert from 'node:assert/strict'
import { mirrorPage } from './lib/mirror.mjs'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { launchChrome } from './kit.mjs'

const url = process.argv[2]
if (!url) throw new Error('Pass the URL of the built podium folder')
const pictures = process.argv[3]
if (pictures) mkdirSync(pictures, { recursive: true })
const isCarMesh = (u) => /\/car\/.*[0-9a-f]{64}\.(?:bin|hms|glb|vlod)$/.test(u)
const browser = await launchChrome()
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  if (pictures) await mirrorPage(page)
  page.setDefaultTimeout(45000)
  let allowMesh
  const release = new Promise(resolve => { allowMesh = resolve })
  const meshes = []
  page.on('request', request => { if (isCarMesh(request.url())) meshes.push(request.url()) })
  await page.route(u => isCarMesh(u.href), async route => { await release; await route.continue() })
  const meshRequest = page.waitForRequest(request => isCarMesh(request.url()))
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await meshRequest
  assert.ok(await page.getByText(/^Loading /).first().isVisible())
  allowMesh()
  await page.locator('#podium-load').waitFor({ state: 'detached' })
  const initial = await page.evaluate(() => ({
    light: engine.workbench.getLighting().preset,
    mode: engine.upscaler.mode,
    preset: engine.upscaler.preset,
    scale: engine.scale,
    asset: engine.workbench.status().asset,
  }))
  assert.equal(initial.light, 'nfs-cyber')
  // The tier follows the GPU (an integrated one starts at no upscaler and 0.8), so it is reported, not asserted.
  console.log(`  graphics: ${initial.mode} ${initial.preset} ${initial.scale}`)
  const meshView = initial.asset.renderer === 'husk' || initial.asset.renderer === 'sculpted'
  if (meshView) assert.equal(meshes.length, 1, 'the first car alone is downloaded')
  else assert.equal(initial.asset.heroMesh.status, 'ready')
  assert.equal(await page.locator('.free-camera').isChecked(), false)
  await page.getByRole('button', { name: 'Open the inspector', exact: true }).click()
  assert.equal(await page.locator('.scenes').inputValue(), 'nfs-cyber')
  const variants = page.locator('input[name="podium-variant"]')
  if (meshView) assert.equal(await variants.count(), 0, 'a full mesh or sculpted car is coloured by Paint & Finish')
  else {
    await variants.nth(1).evaluate(input => input.click())
    const changed = await page.evaluate(() => engine.workbench.status().asset)
    assert.equal(changed.variant, 1)
    assert.equal(changed.thingId, initial.asset.thingId)
    assert.deepEqual(changed.heroMesh.instances.map(x => x.generation), initial.asset.heroMesh.instances.map(x => x.generation))
  }
  const models = page.locator('.model')
  const choices = await models.locator('option').evaluateAll(options => options.map(option => option.value))
  if (choices.length > 1) {
    const original = await models.inputValue()
    const token = await page.evaluateHandle(() => document)
    const idOf = car => decodeURIComponent(car.split('/').pop()).replace(/\.json$/, '')
    const waitForStaged = car => page.waitForFunction(([car, id]) => {
      const { record } = engine.podium
      const onStage = engine.alive.things.filter(thing => thing.alive)
      const asset = engine.workbench.status().asset
      if (record.car !== car || onStage.length !== 1 || document.querySelector('.model').value !== car) return false
      return record.sculpted ? asset?.renderer === 'sculpted' && asset.sculptedName === id && engine.workbench.sculptedReady()
        : record.pack ? asset?.renderer === 'husk' && asset.huskName === id && engine.workbench.huskWheelsDrawn()
        : asset?.renderer !== 'husk' && asset?.renderer !== 'sculpted' && asset?.heroMesh?.status === 'ready'
    }, [car, idOf(car)])
    // A colour and a finish given to one car are that car's: the next one, coloured, gets no finish with it.
    const meshCars = await page.evaluate(() => engine.podium.record.cars.filter(c => c.pack || c.sculpted).map(c => c.car))
    if (meshView && meshCars.length > 1) {
      await page.evaluate(() => {
        const wb = engine.workbench, set = wb.setHuskPaint
        wb.setHuskPaint = paint => { globalThis.huskPaint = paint; return set(paint) }
        return wb.action('setPaint', { colour: [200, 20, 20], material: 2 })
      })
      const next = meshCars.find(car => car !== original)
      assert.ok(await page.evaluate(() => huskPaint.finish), 'the first car took a finish')
      await models.selectOption(next)
      await waitForStaged(next)
      await page.evaluate(() => engine.workbench.action('setPaint', { colour: [20, 20, 200] }))
      assert.equal(await page.evaluate(() => huskPaint.finish), undefined, "a car does not wear the last one's finish")
      await page.evaluate(() => engine.workbench.action('setPaint', { reset: true }))
      const nextIsHusk = await page.evaluate(() => engine.workbench.status().asset?.renderer === 'husk')
      if (nextIsHusk) assert.equal(await page.locator('.reverse').isVisible(), false, 'a full mesh car has no reverse lamp to switch')
      await models.selectOption(original)
      await waitForStaged(original)
    }
    for (const car of [...choices.filter(value => value !== original), original]) {
      const before = meshes.length, started = Date.now()
      await models.selectOption(car)
      await waitForStaged(car)
      console.log(`  ${idOf(car)}: ${Date.now() - started} ms`)
      assert.ok(meshes.length > before && meshes.slice(before).every(u => new URL(u).pathname.startsWith(new URL(car, url).pathname.replace(/[^/]+$/, ''))), 'picking a car downloads that car')
      assert.equal(await token.evaluate(doc => doc === document), true)
      assert.equal(await page.locator('#podium-load').count(), 0)
      if (pictures) {
        // Past the camera's flight, with the history settled.
        await page.waitForTimeout(1500)
        await page.evaluate(() => globalThis.__vwMirrorFlush())
        await page.screenshot({ path: join(pictures, `${idOf(car)}.png`) })
      }
    }
    // Several picks in one input turn, with the orbit held: the last one wins and those between are never downloaded.
    const before = meshes.length
    await page.keyboard.down('KeyD')
    await models.evaluate((select, values) => {
      for (const value of values) {
        select.value = value
        select.dispatchEvent(new Event('change'))
      }
    }, choices)
    await waitForStaged(choices.at(-1))
    await page.keyboard.up('KeyD')
    assert.ok(meshes.slice(before).every(u => new URL(u).pathname.startsWith(new URL(choices.at(-1), url).pathname.replace(/[^/]+$/, ''))), 'skipped cars are not downloaded')
    const pose = await page.evaluate(() => engine.workbench.status().pose)
    assert.ok(Math.hypot(pose.x, pose.z) < 50, 'orbit stayed on the turntable')
    await models.selectOption(original)
    await waitForStaged(original)
    // A car that cannot be downloaded leaves the one on the stage, and is taken off the list.
    const alt = choices.find(value => value !== original)
    await page.route(new URL(alt, url).href, route => route.fulfill({ status: 503, body: 'Unavailable' }))
    await models.selectOption(alt)
    await page.waitForFunction(() => document.querySelectorAll('.model option:disabled').length === 1)
    await waitForStaged(original)
    console.log(`podium lineup: drew ${choices.length} models, each downloaded when it was picked`)
  }
  await page.getByRole('button', { name: 'Collapse the inspector' }).click()
  await page.locator('.rt-trig').click()
  await page.locator('#radio-picker[open]').waitFor()
  await page.waitForFunction(() => document.querySelector('.rt-trig').classList.contains('playing'))
  assert.match(await page.locator('.rt-trig').getAttribute('aria-label'), /Bay Drive FM/)
  // A link to a car in the older mesh format, whatever the first car is.
  const older = await page.evaluate(() => engine.podium.record.cars?.find(c => !c.pack && !c.sculpted)?.car)
  if (meshView && older) {
    const link = new URL(url); link.searchParams.set('model', older)
    await page.goto(link.href, { waitUntil: 'domcontentloaded' })
    await page.locator('#podium-load').waitFor({ state: 'detached' })
    const linked = await page.evaluate(() => ({ car: engine.podium.record.car, asset: engine.workbench.status().asset }))
    assert.equal(linked.car, older)
    assert.equal(linked.asset.heroMesh?.status, 'ready')
  }
  await page.route('**/car/**/*.json', route => route.fulfill({ status: 503, body: 'Unavailable' }))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('link', { name: 'Reload the podium' }).waitFor()
  console.log('podium visit: loading, first hero frame, light and graphics defaults, in-place paint, Bay Drive FM and failed car load passed')
} finally {
  await browser.close()
}
