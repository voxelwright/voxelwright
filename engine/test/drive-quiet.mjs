// Driving makes no clang of its own. A driven car is a living body, and the page heard its own speeding up and
// braking as blows on a loose piece: it rang its material's struck sound, a steel plate for a car, a few times a
// second while driving on clear road (the owner's iPhone recording, December 1, 2026). A car's meetings are
// heard from what the solver says struck what (world.ts `struck`), never from how its speed changes.
//
// Real Chrome, the real page and core; the synthesiser's plays are counted, not heard.
//
//   node test/drive-quiet.mjs
import { chrome, serve, still } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const browser = await chrome()
const server = await serve('/dev/null')
try {
  const page = await (await browser.newContext({ viewport: { width: 960, height: 540 } })).newPage()
  page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
  await page.goto(`${server.url}/city?fly=0&radio=0&people=0&fire=0`)
  await page.waitForFunction(() => globalThis.engine, null, { timeout: 90_000 })
  await still(page)
  // Sound starts on the first gesture.
  await page.mouse.click(480, 270)
  await page.waitForFunction(() => globalThis.engine.ears, null, { timeout: 15_000 })
  await page.evaluate(async () => {
    const e = globalThis.engine, { HIT } = await import('/page/sound/kinds.ts'), hits = new Set(Object.values(HIT)), v = e.ears.voice, play = v.play.bind(v)
    globalThis.__heard = { hits: 0, all: 0 }
    v.play = (p, o) => { globalThis.__heard.all++; if (hits.has(p)) globalThis.__heard.hits++; return play(p, o) }
    const told = e.ears.told.bind(e.ears)
    globalThis.__struck = 0
    e.ears.told = (t, m) => { globalThis.__struck += t.struck.filter((s) => s.speed >= 16).length; return told(t, m) }
  })
  const got = await page.evaluate(async () => {
    const e = globalThis.engine, x = Math.round(e.pose.x * 10) + 60, z = Math.round(e.pose.z * 10), g = Math.round(e.ground(x / 10, z / 10) * 10)
    const car = await e.alive.spawn(e.car([x, g + 5, z]))
    await new Promise((r) => setTimeout(r, 1500))
    e.alive.mount(car)
    return e.alive.riding === car
  })
  check(got, 'a car is brought to life and driven')
  await wait(2500)
  await page.evaluate(() => { globalThis.__heard.hits = 0; globalThis.__heard.all = 0; globalThis.__struck = 0; globalThis.engine.input.hold('KeyW', true) })
  await wait(7000)
  await page.evaluate(() => { globalThis.engine.input.hold('KeyW', false); globalThis.engine.input.hold('KeyS', true) })
  await wait(2500)
  await page.evaluate(() => globalThis.engine.input.hold('KeyS', false))
  await wait(3000)
  const out = await page.evaluate(() => ({ ...globalThis.__heard, struck: globalThis.__struck, kmh: globalThis.engine.alive.telemetry?.kmh ?? 0 }))
  check(out.all > 0, `the drive is heard (${out.all} sounds: door, shifts, pops)`)
  check(out.struck === 0, `it meets nothing on the way (${out.struck} meetings)`)
  check(out.hits === 0, `and nothing is struck: ${out.hits} struck-material sounds from speeding up to ~55 km/h and braking`)
} catch (e) { check(false, `the check itself failed: ${e.stack ?? e}`) }
await browser.close().catch(() => {})
server.stop()
if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('drive-quiet: ok')
process.exit(0)
