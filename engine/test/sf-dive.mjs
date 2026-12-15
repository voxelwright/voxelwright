// #1820. Cross the SF channel in one refresh. Measure JS submission,
// completion of submitted GPU work and refresh gaps independently.
import { quiet, start, seen } from './kit.mjs'
import { PLAY_BOUNDS } from './play-verdict.mjs'
import { openStreet } from './sf-brick-fixture.mjs'

const giveQuiet = await quiet()
const { city, check, failures, finish } = await start()
const timeout = 120000
function observePipelines() {
  window.dives = []
  for (const method of ['createComputePipeline', 'createRenderPipeline', 'createComputePipelineAsync', 'createRenderPipelineAsync']) {
    const orig = GPUDevice.prototype[method]
    GPUDevice.prototype[method] = function (desc) {
      const start = performance.now()
      const p = orig.call(this, desc)
      if (desc.compute?.constants?.UNDERWATER || desc.fragment?.constants?.UNDERWATER) {
        const row = { label: desc.label, method, call: performance.now() - start }
        window.dives.push(row)
        if (p.then) p.then(() => { row.elapsed = performance.now() - start })
      }
      return p
    }
  }
}

async function dive() {
  const e = engine, rec = e.recorder, sample = rec.frame, presented = rec.onPresented
  const first = {}, rows = []
  let begin, fence, off, timer
  try {
    // Drain before starting the clock. A running loop would put more
    // frames ahead of the dive while the fence is pending.
    e.pause(true)
    await e.gpu.device.queue.onSubmittedWorkDone()
    e.pause(false)
    rec.frame = function (dt, gap, now, raw) {
      sample.call(this, dt, gap, now, raw)
      if (begin && now >= begin && rows.length < 5) {
        const laps = raw.timeline.read(now - gap, now)
        rows.push({ gap, cpu: Object.values(laps).reduce((a, b) => a + b, 0), present: laps.present ?? 0 })
      }
    }
    rec.onPresented = function (canvas) {
      if (begin && e.march.under && !fence) {
        first.submit = performance.now() - begin
        fence = e.gpu.device.queue.onSubmittedWorkDone().then(() => { first.done = performance.now() - begin })
      }
      return presented.call(this, canvas)
    }
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Incomplete dive ' + JSON.stringify({ first, rows, pipes: window.dives, y: e.pose.y, under: e.march.under }))), 90000)
      off = e.watch(() => {
        if (!begin) { begin = performance.now(); e.pose.y = -1.01 }
        else if (rows.length >= 5 && fence) resolve()
      })
    })
    await fence
    return { first, rows, pipes: window.dives, faults: e.gpu.faults.length, under: e.march.under }
  } finally {
    clearTimeout(timer)
    off?.()
    rec.frame = sample
    rec.onPresented = presented
  }
}

try {
  for (const cycle of [true, false]) for (const hour of [12, 19]) {
    const label = (cycle ? 'Min → Ultra → Medium' : 'cold Medium') + ' at ' + hour
    const street = await openStreet((query, options) => {
      const params = new URLSearchParams(query)
      params.set('at', '53017.06,5,69453.84')
      params.set('look', '170,0')
      params.set('hour', hour)
      params.set('scale', '0.25')
      return city(params.toString(), { ...options, dpr: 1, beforeGoto: async page => {
        await options.beforeGoto(page)
        await page.addInitScript(observePipelines)
      } })
    }, failures, 'paged', { quality: 'med' })
    const { page } = street
    console.log(label)
    await street.ready()
    await page.waitForFunction(() => engine.recorder && engine.frames > 10, null, { timeout })
    await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over { display: none }' })
    const boot = await page.evaluate(() => ({
      preset: engine.graphics.preset, ground: engine.ground(engine.pose.x, engine.pose.z),
      under: engine.march.under, pipes: window.dives,
    }))
    check(street.tiles > 0 && boot.ground < -1.01 && !boot.under && boot.preset === 'med', 'starts above open water on Medium')
    check(boot.pipes.length === 2 && boot.pipes.every(p => Number.isFinite(p.elapsed)),
      'underwater pipelines ready before play ' + boot.pipes.map(p => p.label + ' ' + p.elapsed?.toFixed(1) + ' ms').join(', '))
    if (cycle) for (const preset of ['min', 'ultra', 'med']) {
      const frame = await page.evaluate(preset => { engine.graphics.preset = preset; return engine.frames }, preset)
      await page.waitForFunction(({ preset, frame }) => engine.graphics.preset === preset && engine.frames > frame + 3, { preset, frame }, { timeout })
      check(await page.evaluate(() => engine.march.fastShade === engine.graphics.features.fastShade), preset + ' shading applied')
    }
    for (let i = 0; i < 2; i++) {
      const { first, rows, pipes, faults, under } = await page.evaluate(dive)
      const peak = key => Math.max(...rows.map(r => r[key]))
      const ms = n => n.toFixed(1)
      const what = label + (i ? ' repeat' : ' first dive')
      check(under && !faults && pipes.length === boot.pipes.length, what + ' crossed without GPU faults or new underwater pipelines')
      check(Math.max(first.submit, first.done, peak('gap')) <= PLAY_BOUNDS.stallMs,
        `${what} (ms) to submit ${ms(first.submit)}, through fence ${ms(first.done)}, peak gap ${ms(peak('gap'))}, CPU ${ms(peak('cpu'))}, present ${ms(peak('present'))}`)
      // Read pixels outside the timing window so the readback cannot create a stall.
      const { rgb: [r, g, b] } = await seen(page)
      check(g > 2 * r && b > 2 * r, `${what} blue-green picture, RGB ${[r, g, b].map(n => n.toFixed(2))}`)
      await page.evaluate(() => { engine.pose.y = 5 })
      await page.waitForFunction(() => !engine.march.under)
    }
    if (!cycle && hour === 19) {
      // Look at the bed from two metres up. A red point at the eye must
      // light it even with the lean shading path and no local shadow rays.
      const frame = await page.evaluate(ground => {
        engine.pose.y = Math.min(-1.01, ground + 2)
        engine.pose.pitch = -1.45
        return engine.frames
      }, boot.ground)
      await page.waitForFunction(f => engine.march.under && engine.frames > f + 12, frame, { timeout })
      const { rgb: [dark] } = await seen(page)
      const added = await page.evaluate(() => {
        const lights = engine.march.localLights, finish = lights.finishFrame
        lights.finishFrame = function () {
          lights.addPoint(lights.eyeX, lights.eyeY, lights.eyeZ, 30, 0, 0, 100, 40, 0, 1000)
          return finish.call(lights)
        }
        return engine.frames
      })
      await page.waitForFunction(f => engine.frames > f + 12, added, { timeout })
      const { rgb: [lit] } = await seen(page)
      check(lit > dark + 0.03, `seabed responds to local light, red ${dark.toFixed(3)} → ${lit.toFixed(3)}`)
    }
    await page.close()
  }
} catch (err) { failures.push(err.stack) }
giveQuiet()
await finish('sf-dive')
