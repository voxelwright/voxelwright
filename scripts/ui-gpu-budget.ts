// Measure the shipped game at 1080p. Time the first hardware pass through
// the final output. Summing pass durations double-counts work on tile GPUs.
import { resolve } from 'node:path'
import type { Browser } from 'playwright'
import { plain } from '../engine/player/serve.ts'
import { CHROME, launchChrome, quiet } from '../engine/test/kit.mjs'
import { HARDWARE_PRESETS } from '../engine/kit/src/core/hardware-theme.js'

/** What the clock keeps on the page: the panels baked, why it could not time, and each frame's milliseconds (null: not sampling). */
interface UiTiming { bakes: number; error: string; samples: number[] | null }
declare global {
  var uiTiming: UiTiming
}

const budget = 0.6
const count = 48
if (process.argv.length !== 3) throw new Error('Usage: node scripts/ui-gpu-budget.ts SF_BUILD_DIRECTORY')

// Only the measuring browser requests a GPU clock. Never allocate a timing
// buffer in the player or stall a frame waiting for the preceding sample.
function installClock(build: (typeof HARDWARE_PRESETS)['atomic-jade']['build']) {
  localStorage.setItem('vw.hwBuild', JSON.stringify(build))
  window.uiTiming = { bakes: 0, error: '', samples: null }
  const request = GPUAdapter.prototype.requestDevice
  GPUAdapter.prototype.requestDevice = async function (options: GPUDeviceDescriptor = {}) {
    if (!this.features.has('timestamp-query')) {
      window.uiTiming.error = 'The adapter has no timestamp-query support'
      return request.call(this, options)
    }
    const requiredFeatures = [...new Set<GPUFeatureName>([...(options.requiredFeatures ?? []), 'timestamp-query'])]
    const device = await request.call(this, { ...options, requiredFeatures })
    const querySet = device.createQuerySet({ type: 'timestamp', count: 2 })
    const resolve = device.createBuffer({ size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    const read = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const create = device.createCommandEncoder.bind(device)
    let busy = false
    device.createCommandEncoder = desc => {
      const cmd = create(desc)
      const samples = window.uiTiming.samples
      if (!samples || desc?.label !== 'hardware-ui') return cmd
      // Count every bake during the idle window, even while the previous
      // timestamp is being read back and this frame cannot get a clock.
      const timing = !busy
      let start = false, end = false
      const compute = cmd.beginComputePass.bind(cmd), render = cmd.beginRenderPass.bind(cmd)
      // A retained frame can consist of just the cover. Start at the
      // first pass of any kind, including guide and cache updates.
      const stamp = <D extends GPURenderPassDescriptor | GPUComputePassDescriptor | undefined>(d: D, last = false): D => {
        const first = !start
        start = true
        if (last) end = true
        if (!first && !last) return d
        const timestampWrites: GPURenderPassTimestampWrites & GPUComputePassTimestampWrites = { querySet }
        if (first) timestampWrites.beginningOfPassWriteIndex = 0
        if (last) timestampWrites.endOfPassWriteIndex = 1
        return { ...d, timestampWrites }
      }
      cmd.beginRenderPass = d => {
        if (d.label === 'hw-ui-bake') window.uiTiming.bakes++
        return render(timing ? stamp(d, d.label === 'hw-ui') : d)
      }
      if (!timing) return cmd
      // (Every compute pass of the hardware UI is begun with a descriptor: its label.)
      cmd.beginComputePass = d => compute(stamp(d, d!.label === 'hw-ui'))
      const finish = cmd.finish.bind(cmd)
      cmd.finish = options => {
        if (!start || !end) {
          window.uiTiming.error = 'Missing the hardware pass or its final output'
          return finish(options)
        }
        cmd.resolveQuerySet(querySet, 0, 2, resolve, 0)
        cmd.copyBufferToBuffer(resolve, 0, read, 0, 16)
        busy = true
        // The game submits finish() synchronously before this microtask runs.
        queueMicrotask(async () => {
          try {
            await read.mapAsync(GPUMapMode.READ)
            const [a, b] = new BigUint64Array(read.getMappedRange())
            if (b > a) samples.push(Number(b - a) / 1e6)
          } catch (e) { window.uiTiming.error = String(e) }
          finally { read.unmap(); busy = false }
        })
        return finish(options)
      }
      return cmd
    }
    return device
  }
}

// (Null only where a wait was given with `within`: without one it holds every turn, or throws.)
const release = (await quiet())!
let browser: Browser | undefined, site: Awaited<ReturnType<typeof plain>> | undefined
try {
  site = await plain(resolve(process.argv[2]), '127.0.0.1', 0)
  browser = await launchChrome({ ...CHROME, headless: true }) as Browser
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 })
  await page.addInitScript(installClock, HARDWARE_PRESETS['atomic-jade'].build)
  await page.goto(site.url + '/sf/index.html?arrival=0')
  await page.waitForFunction(() => globalThis.engine?.seen?.whole && engine.explore && engine.playHud, null, { timeout: 120000 })
  await page.evaluate(() => { engine.scale = 0.75; void engine.explore!.go() })
  await page.waitForFunction(() => engine.explore!.state === 'in' && engine.me.feet, null, { timeout: 90000 })
  for (const name of ['play', 'settings', 'report']) {
    if (name !== 'play') await page.keyboard.press('Escape')
    if (name === 'report') {
      await page.locator('#realm-sky').waitFor({ state: 'hidden' })
      await page.keyboard.press('F8')
      await page.locator('.fb-shot-frame').waitFor()
    }
    if (name === 'settings') await page.locator('#realm-sky').waitFor()
    await page.waitForTimeout(1500)
    await page.evaluate((modal) => {
      // (With a panel open and no overlay this is `false`, whose width is no more 1920 than null's.)
      const canvas = document.querySelector<HTMLCanvasElement>('[data-hw-overlay]') ?? (!modal && document.querySelector('body > canvas')) as HTMLCanvasElement | null
      if (canvas?.width !== 1920 || canvas.height !== 1080 || !document.querySelector('[data-vx-gpu="1"]')) {
        throw new Error(window.uiTiming.error || 'Expected a live hardware UI at 1920 × 1080')
      }
      window.uiTiming.bakes = 0
      window.uiTiming.samples = []
    }, name !== 'play')
    await page.waitForFunction((n: number) => uiTiming.error || uiTiming.samples!.length >= n, count, { timeout: 60000 })
    const { times, bakes } = await page.evaluate(() => {
      const { error, samples } = uiTiming
      uiTiming.samples = null
      if (error) throw new Error(error)
      return { times: samples!, bakes: uiTiming.bakes }
    })
    const sorted = times.slice(0, count).sort((a, b) => a - b)
    const p50 = (sorted[count / 2 - 1] + sorted[count / 2]) / 2
    const p95 = sorted[Math.ceil(0.95 * count) - 1]
    console.log(name, { count, bakes, p50, p95, budget, unit: 'ms' })
    if (p95 >= budget || (name === 'settings' && bakes !== 0)) process.exitCode = 1
  }
} finally {
  try { await browser?.close() } finally { site?.stop(); release() }
}
