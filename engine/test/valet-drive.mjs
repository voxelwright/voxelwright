// Every vehicle the Valet lists, called, sat in and driven in San Francisco (#1861): it is delivered on the street, its
// full mesh draws it, it stands on its wheels, and it moves off and stays upright when the throttle is held. Frames
// are saved to look at: the vehicle from outside, and the view from its seat.
//
//   node test/valet-drive.mjs --dist <an SF build> [--only bus,kart] [--phone] [--shots <dir>]
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { arg, CHROME, has, here, turn } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { meshFleet } from '../page/valet-models.ts'

const dist = arg('dist', join(here, 'dist-sf')), phone = has('phone')
const shots = arg('shots', join(homedir(), '.village', 'engine', 'sf', 'valet-drive'))
const ids = arg('only', null)?.split(',') ?? [...meshFleet]
// Geary Boulevard, wide, straight and near level, and the way the player faces on it (metres, radians).
const AT = arg('at', '50050,67860,1.73').split(',').map(Number)
mkdirSync(shots, { recursive: true })
const site = await plain(dist, '127.0.0.1', 0)
const back = await turn()
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { back(); process.exit(1) })
const browser = await chromium.launch(CHROME)
const failed = []
try {
  const context = await browser.newContext(phone ? { viewport: { width: 844, height: 390 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  page.setDefaultTimeout(180_000)
  page.on('pageerror', (e) => failed.push(`page error: ${e.message}`))
  await page.goto(`${site.url}/sf/index.html?hour=13&intro=0&sound=0&seat=1${phone ? '&tier=phone&huskVariant=phone' : ''}`)
  await page.waitForFunction(() => globalThis.engine?.huskResidency && globalThis.engine?.carSummon && globalThis.engine?.explore?.state === 'in')
  await page.evaluate(([x, z, yaw]) => { const e = globalThis.engine; if (e.me.on) e.me.walk(false); Object.assign(e.pose, { x, z, y: e.ground(x, z) + 3, yaw, pitch: -0.1 }) }, AT)
  await page.waitForFunction(() => { const s = globalThis.engine.world.stats; return s.wanted === 0 && s.stale === 0 && s.ready > 0 })
  for (const id of ids) {
    const got = await page.evaluate(async ({ id, at }) => {
      const e = globalThis.engine, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      if (e.alive.riding) e.alive.mount(null)
      await sleep(600)
      if (e.me.on) e.me.walk(false)
      Object.assign(e.pose, { x: at[0], z: at[1], y: e.ground(at[0], at[1]) + 3, yaw: at[2] })
      let thing = null
      for (let i = 0; i < 4 && !thing; i++) { thing = await e.carSummon.summon({ model: id, color: 'Red' }); if (!thing) await sleep(700) }
      if (!thing) return { why: 'not delivered' }
      const t0 = performance.now()
      // The police car is the one model still in the older mesh format, which comes with its record.
      const packed = e.huskStreet().models[id] !== undefined
      while (packed && performance.now() - t0 < 45_000 && !e.huskLoad.models[id]?.readyAt) await sleep(200)
      const ready = !packed || e.huskLoad.models[id]?.readyAt ? Math.round(performance.now() - t0) : null
      e.alive.mount(thing)
      await sleep(1500)
      globalThis.__thing = thing
      const w = e.alive.where(thing)
      return { name: thing.name, ready, y: w.at[1] - e.ground(w.at[0] / 10, w.at[2] / 10) * 10, tall: thing.size?.[1], error: e.huskLoad.models[id]?.error ?? null }
    }, { id, at: AT })
    if (got.why) { failed.push(`${id}: ${got.why}`); console.log(`FAIL ${id}: ${got.why}`); continue }
    await page.screenshot({ path: join(shots, `${id}${phone ? '-phone' : ''}-out.png`) })
    const run = await page.evaluate(async () => {
      const e = globalThis.engine, t = globalThis.__thing, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const up = () => { const [x, , z] = e.alive.where(t).rot ?? t.rot ?? [0, 0, 0, 1]; return 1 - 2 * (x * x + z * z) }
      const a = [...e.alive.where(t).at]
      let least = up(), top = 0
      e.input.hold('KeyW', true)
      for (let i = 0; i < 25; i++) { await sleep(100); least = Math.min(least, up()); top = Math.max(top, e.alive.telemetry?.kmh ?? 0) }
      e.input.hold('KeyW', false)
      const b = e.alive.where(t).at
      e.input.hold('KeyS', true); await sleep(1200); e.input.hold('KeyS', false)
      e.alive.view(true)
      await sleep(900)
      return { metres: Math.hypot(b[0] - a[0], b[2] - a[2]) / 10, upright: least, kmh: top }
    })
    await page.screenshot({ path: join(shots, `${id}${phone ? '-phone' : ''}-seat.png`) })
    await page.evaluate(() => globalThis.engine.alive.view(false))
    const faults = []
    if (got.ready === null) faults.push(`its mesh never loaded${got.error ? ` (${got.error})` : ''}`)
    if (run.metres < 1) faults.push(`moved only ${run.metres.toFixed(1)} m in 2.5 s`)
    if (run.upright < 0.85) faults.push(`tipped over (up ${run.upright.toFixed(2)})`)
    console.log(`${faults.length ? 'FAIL' : 'ok  '} ${id} (${got.name}): mesh in ${got.ready} ms, ${run.metres.toFixed(1)} m, ${Math.round(run.kmh)} km/h, up ${run.upright.toFixed(2)}${faults.length ? `: ${faults.join('; ')}` : ''}`)
    for (const f of faults) failed.push(`${id}: ${f}`)
  }
} finally { await browser.close(); back(); site.close?.() }
if (failed.length) { console.error(`valet-drive: ${failed.length} faults\n${failed.join('\n')}`); process.exit(1) }
console.log(`valet-drive: ${ids.length} vehicles delivered, drawn and driven`)
process.exit(0)
