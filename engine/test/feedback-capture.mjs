// A feedback report must not freeze the page it reports on (#707). The owner's iPhone bundle of December 5, 2026
// ended in a 6,560 ms frame stall that began when Report was tapped in the settings: the report's pick drew a readback
// variant of `march-shade` that no frame had drawn, and WebKit compiles a pipeline's Metal on its first draw, on the
// GPU process's one serial queue (raw-webgpu, #431: 4-6 s for a cold `march-shade` on an M1).
//
// On a phone-shaped page (440 x 755, 3x, touch: the phone tier), with the city drawn and still:
//   - opening the report the way the settings' Report button does (`engine.feedback.open()`) makes no render or
//     compute pipeline, sync or async (on Chrome the compile is cheap, so the count is what fails, not the time);
//   - the report still has a pick, and the pick read from the drawn frame (`march.pickDrawn`) agrees with the old
//     drawn pick (`march.pick`) on material and colour, and on distance within a cell.
//
//   node test/feedback-capture.mjs
import { start, still } from './kit.mjs'

const { url, page, check, finish } = await start()
const p = await page({ size: [440, 755], dpr: 3, phone: true })
await p.goto(`${url}/city?fly=0`)
await p.waitForFunction(() => globalThis.engine?.recorder && globalThis.engine?.feedback && globalThis.engine?.world?.stats?.ready > 0, null, { timeout: 90_000 })
await still(p, { limit: 90_000 })
// Look a little down the street, so the middle of the picture is the town and not the sky.
await p.evaluate(() => { globalThis.engine.pose.pitch = -0.25 })
await p.waitForTimeout(800)

const seen = await p.evaluate(async () => {
  const e = globalThis.engine
  const { TIER } = await import('/page/bay.ts')
  const made = []
  const names = ['createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']
  const was = {}
  for (const n of names) {
    was[n] = GPUDevice.prototype[n]
    GPUDevice.prototype[n] = function (d) { made.push(`${n} ${d?.label ?? ''}`.trim()); return was[n].call(this, d) }
  }
  let worst = 0, last = performance.now(), on = true
  const tick = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; if (on) requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  await new Promise((r) => setTimeout(r, 400))
  worst = 0
  e.recorder.clear()
  const began = performance.now()
  await e.feedback.open()
  const openMs = performance.now() - began
  await new Promise((r) => setTimeout(r, 400))
  on = false
  for (const n of names) GPUDevice.prototype[n] = was[n]
  const opened = e.feedback.isOpen
  e.feedback.close()
  const report = await e.recorder.report('', { screenshot: false, submit: false })
  const drawn = e.march.pickDrawn ? await e.march.pickDrawn(0.5, 0.5) : null
  const old = await e.march.pick(e.view())
  return { tier: TIER, made, openMs, worst, opened, pick: report.payload.pick, drawn, old }
})

check(seen.tier === 'phone', `the page is on the phone tier (${seen.tier})`)
check(seen.opened, 'the report opened')
check(seen.made.length === 0, `opening the report made no pipeline (${seen.made.length}${seen.made.length ? `: ${seen.made.join(', ')}` : ''}; open ${Math.round(seen.openMs)} ms, worst frame gap ${Math.round(seen.worst)} ms)`)
check(Boolean(seen.pick && seen.pick.material > 0), `the report has a pick (${JSON.stringify(seen.pick && { distanceM: seen.pick.distanceM, material: seen.pick.material, colour: seen.pick.colour })})`)
const agree = seen.drawn && seen.old && seen.drawn.material === seen.old.material && seen.drawn.colour === seen.old.colour && Math.abs(seen.drawn.t - seen.old.t) <= 1
check(Boolean(agree), `the drawn frame's pick agrees with a drawn pick (frame ${JSON.stringify(seen.drawn)}, drawn ${JSON.stringify(seen.old)})`)
await finish('feedback-capture')
