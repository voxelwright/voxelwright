// #1658, #1924. Current checkout on a staged city. The page's byte ledger counts
// explicit destruction. This is a phone-shaped Chromium run, not a Jetsam reading.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { arg, CHROME, has, here, launchChrome, turn } from './kit.mjs'
import { overlay } from './sf-overlay.mjs'
import { NIGHT_CHASE_WAYPOINTS, runHighSpeedDriveBeat, setupScenario } from './scenarios.mjs'
import { estimateTextureBytes } from '../probe/gpu.ts'

const boot = has('med-start') ? 'med' : 'min'
const size = { width: 826, height: 378 }
const site = await overlay(resolve(here, arg('dist', 'dist-sf')), here)
const release = await turn()
let browser
try {
  browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  const page = await browser.newPage({ viewport: size, screen: { width: 956, height: 440 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(setup => {
    localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false }))
    for (const [key, value] of [['deviceMemory', undefined], ['hardwareConcurrency', 4]]) Object.defineProperty(Navigator.prototype, key, { get: () => value })
    // Record descriptors only. Holding the objects would defeat reclamation.
    const live = new Map(), ids = new WeakMap(), faults = []
    let id = 0
    const request = GPUAdapter.prototype.requestDevice
    GPUAdapter.prototype.requestDevice = async function (...args) {
      const device = await request.apply(this, args)
      device.addEventListener('uncapturederror', e => faults.push(e.error.message))
      device.lost.then(info => { if (info.reason !== 'destroyed') faults.push('lost ' + info.message) })
      return device
    }
    for (const kind of ['Texture', 'Buffer']) {
      const name = 'create' + kind, create = GPUDevice.prototype[name]
      const proto = globalThis['GPU' + kind].prototype, destroy = proto.destroy
      GPUDevice.prototype[name] = function (d) {
        const obj = create.call(this, d)
        ids.set(obj, ++id)
        live.set(id, { kind, label: d.label, size: d.size, format: d.format, mipLevelCount: d.mipLevelCount, sampleCount: d.sampleCount, dimension: d.dimension })
        return obj
      }
      proto.destroy = function () { live.delete(ids.get(this)); return destroy.call(this) }
    }
    globalThis.audit = { live: () => [...live.values()], faults, made: () => id }
  }, boot)
  await page.goto(site.url + '/sf/index.html?intro=0&hour=21.5')
  await page.waitForFunction(() => globalThis.engine?.seen.whole > 0 && engine.pipelines?.loaderDismissed !== false && (engine.explore || engine.alive?.riding || engine.me?.feet), null, { timeout: 180_000 })
  if (await page.evaluate(() => !!engine.explore)) {
    await page.evaluate(() => void engine.explore.go())
    await page.waitForFunction(() => engine.explore.state === 'in' && engine.me.feet, null, { timeout: 90_000 })
  }
  await page.evaluate(() => { engine.scale = 0.9 })
  const setup = await setupScenario(page, 'night-police-chase', { seed: 1 })
  assert.ok(setup.ok)
  const drive = await runHighSpeedDriveBeat(page, { durationSec: 10, seed: setup.seed, waypoints: NIGHT_CHASE_WAYPOINTS, targetKmh: 165, weave: true })
  console.log(drive)
  assert.ok(drive.distM > 0)
  async function sample(phase, preset) {
    const { live, ...s } = await page.evaluate(async () => {
      const e = engine, m = await e.tiles.memory(), diag = (await e.recorder.snapshot()).diagnostics
      return { device: e.tiles.device, preset: e.graphics.preset, scale: e.scale, gpu: e.gpuLedger(),
        page: m.page, workers: m.workers, mover: diag.mover.wasmBytes, makers: diag.workers.wasmBytes,
        cars: e.huskResidency(), full: e.world.stats.full, crashed: e.world.stats.crashed, pool: e.world.stats.poolUsed * 4,
        faults: audit.faults, live: audit.live() }
    })
    const wasm = s.page + s.workers.reduce((a, b) => a + b, 0)
    console.log(phase, JSON.stringify({ ...s, wasm }))
    if (has('ledger')) for (const kind of ['Buffer', 'Texture']) {
      const top = live.filter(d => d.kind === kind).map(d => [kind === 'Buffer' ? d.size : estimateTextureBytes(d), d.label, d.format, d.size])
      console.log(kind, top.sort(([a], [b]) => b - a).slice(0, 25))
    }
    assert.deepEqual([...errors, ...s.faults], [])
    assert.equal(s.device, 'phone')
    assert.equal(s.preset, preset)
    assert.equal(s.full + s.crashed, 0)
    assert.equal(s.cars.cap, preset === 'min' ? 2 : 4)
    assert.ok(s.mover && s.makers.length === 2 && s.makers.every(Boolean) && s.workers.length >= s.makers.length + 2)
    assert.ok(
      live.some(d => (d.label === 'husk-vertex' || (d.label?.startsWith('sculpted-') && d.label.endsWith('-vertex'))) && d.size > 100_000),
      'detailed cars loaded',
    )
    const ao = live.some(d => d.label === 'gtao-depth-pyramid')
    assert.equal(ao, preset === 'med', 'GTAO follows the selected tier')
    if (preset === 'min') {
      // A Medium boot retains 16 MiB more in its fixed world pool (80 MiB vs 64 MiB, #2509).
      assert.ok(s.gpu.totalBytes < 300_000_000 + (boot === 'med' ? 16 * 2 ** 20 : 0), 'phone min GPU budget')
      assert.ok(s.cars.resident.length <= 2)
      assert.ok(live.filter(d => d.label === 'puffs small').every(d => d.size[0] <= 512), 'no Medium smoke targets')
      assert.ok(wasm < 375_000_000, 'page and all tile workers, including the paged world')
      assert.ok(!live.some(d => d.label === 'husk-mega-vertex'))
      assert.equal(live.filter(d => d.label === 'march-vis0' && d.size[0] > 1).length, 1)
    }
  }
  await page.waitForTimeout(5000)
  assert.equal(await page.evaluate(() => engine.scale), 0.9)
  await sample('drive', boot)
  for (const preset of boot === 'min' ? ['med', 'min'] : ['min']) {
    await page.evaluate(p => { engine.graphics.preset = p; engine.scale = 0.9 }, preset)
    await page.waitForTimeout(5000)
    // A Medium pack may still be uploading a slice per frame. The next
    // residency tick releases the excess once that upload finishes.
    if (preset === 'min') await page.waitForFunction(() => {
      const cars = engine.huskResidency()
      return !cars.loading && cars.resident.length <= cars.cap
    }, null, { timeout: 30_000 })
    await sample('switch', preset)
  }
  for (const scale of [1, 0.95, 0.9]) {
    await page.evaluate(s => { engine.scale = s }, scale)
    await page.waitForTimeout(500)
  }
  // Exercise the visibility handler synchronously. A synthetic event does not
  // simulate WebKit suspending a process or invalidating the Metal swapchain.
  const hide = hidden => page.evaluate(value => {
    if (value) Object.defineProperty(document, 'hidden', { configurable: true, value })
    else delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
    return audit.live().filter(d => d.label === 'march-vis0' && d.size[0] > 1 || d.label === 'puffs small').length
  }, hidden)
  assert.equal(await hide(true), 0)
  await page.setViewportSize({ width: 378, height: 826 })
  await hide(false)
  // Open before the next settled fit, while the page has no screen targets.
  assert.equal(await page.evaluate(() => {
    const before = audit.made()
    engine.realmControls.fold(false)
    const opened = engine.realmControls.settingsOpen
    engine.realmControls.fold(true)
    return opened && audit.made() === before
  }), true)
  await page.waitForTimeout(1000)
  await page.setViewportSize(size)
  await page.waitForTimeout(1500)
  const settings = await page.evaluate(() => {
    const before = audit.made(), t = performance.now()
    engine.realmControls.fold(false)
    return { open: engine.realmControls.settingsOpen, ms: performance.now() - t, allocations: audit.made() - before }
  })
  console.log('Settings', settings)
  assert.ok(settings.open)
  assert.equal(settings.allocations, 0)
  await page.waitForTimeout(1000)
  await sample('Settings after rotation', 'min')
} finally {
  await browser?.close()
  site.stop()
  release()
}
