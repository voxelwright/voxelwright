// The car glow menu under real keys and clicks (#632), in headless Chrome with page/input.ts and no GPU or world:
//   - U in a car's mode opens it, focus goes in, and a driving key pressed while it is open never reaches the car;
//   - Escape closes it and the car's mode has the keys again; U pressed inside it closes it too;
//   - its switches and colours are a switch and a radio group by role and state, and the choice outlives a reload;
//   - a store that throws leaves the defaults and the page still opens.
//
//   node test/car-glow-ui.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = (blockStorage) => `<!doctype html>
<html><head><meta charset="utf-8">
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #222; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }</style>
</head><body>
<canvas id="c"></canvas>
<div id="hud"></div>
<script type="module">
  ${blockStorage ? "Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError') } })" : ''}
  import { input } from '/page/input.ts'
  import { createCarGlow } from '/page/car-glow-ui.ts'
  const controls = input(document.getElementById('c'))
  const log = window.__log = { drive: 0 }
  // A car being driven, standing still, as living.ts would tell of it.
  const car = { alive: true, controls: 'drive', motor: { front: 0 }, size: [44, 14, 20] }
  const alive = { riding: car, inside: false, telemetry: null, wheelDrive: null, where: () => ({ at: [0, 10, 0], rot: [0, 0, 0, 1], front: [1, 0, 0] }) }
  const panels = new Map()
  const glow = window.__glow = createCarGlow({
    alive, input: controls,
    panel: (name) => { let p = panels.get(name); if (!p) { p = document.createElement('div'); p.dataset.panel = name; panels.set(name, p); document.getElementById('hud').append(p) } return p },
    view: () => ({ eye: [-60, 30, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6 }),
    size: () => ({ w: innerWidth, h: innerHeight }), rate: () => 1,
  })
  // The car's own mode, as living.ts pushes it: U opens the menu, W drives.
  controls.push({ name: 'mounted', solid: true, key: (code) => { if (code === 'KeyU') { glow.toggle(); return true } if (code === 'KeyW') { log.drive++; return true } return false } })
  window.__live = () => controls.live('mounted')
  window.__top = () => controls.top
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__glow-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS(false) }))
  await page.goto(`${server.url}/__glow-harness__`)
  await page.waitForFunction(() => window.__ready)
  await page.mouse.click(640, 360)

  await page.keyboard.press('KeyW')
  check(await page.evaluate(() => window.__log.drive) === 1, 'before the menu, W reaches the car')
  await page.keyboard.press('KeyU')
  check(await page.evaluate(() => document.getElementById('glow-picker')?.open === true), 'U in the car opens the car glow menu')
  check(await page.evaluate(() => document.activeElement?.closest('#glow-picker') !== null), 'focus goes into the menu')
  check(await page.evaluate(() => !window.__live()), 'the car\'s mode is under the menu while it is open')
  await page.keyboard.press('KeyW')
  check(await page.evaluate(() => window.__log.drive) === 1, 'W pressed in the menu does not reach the car')

  const roles = await page.evaluate(() => ({
    switches: [...document.querySelectorAll('#glow-picker [role="switch"]')].map((b) => b.getAttribute('aria-checked')),
    radios: [...document.querySelectorAll('#glow-picker [role="radiogroup"] [role="radio"]')].map((b) => [b.textContent, b.getAttribute('aria-checked')]),
  }))
  check(roles.switches.length === 2 && roles.switches.every((s) => s === 'false'), `two switches, both off at first (${roles.switches})`)
  check(roles.radios.length === 8 && roles.radios.filter(([, on]) => on === 'true').length === 1 && roles.radios.every(([name]) => name.length > 3), 'eight named colours in a radio group, one chosen')

  await page.keyboard.press('Enter')
  check(await page.evaluate(() => window.__glow.prefs.glow === true && document.querySelector('#glow-picker [role="switch"]').getAttribute('aria-checked') === 'true'), 'Enter on the focused Underglow switch turns it on')
  await page.click('#glow-picker [data-colour="mission"]')
  await page.keyboard.press('ArrowRight')
  check(await page.evaluate(() => window.__glow.prefs.colour === 'bridge' && document.activeElement?.dataset.colour === 'bridge'), 'arrows move along the colours and choose as they go')

  await page.keyboard.press('Escape')
  check(await page.evaluate(() => document.getElementById('glow-picker').open === false), 'Escape closes the menu')
  check(await page.evaluate(() => window.__live()), `the car's mode has the keys again (top: ${await page.evaluate(() => window.__top())})`)
  await page.keyboard.press('KeyW')
  check(await page.evaluate(() => window.__log.drive) === 2, 'W reaches the car again')

  await page.keyboard.press('KeyU')
  await page.keyboard.press('KeyU')
  check(await page.evaluate(() => document.getElementById('glow-picker').open === false && window.__live()), 'U pressed inside the menu closes it too')

  await page.reload()
  await page.waitForFunction(() => window.__ready)
  check(await page.evaluate(() => JSON.stringify(window.__glow.prefs)) === JSON.stringify({ glow: true, colour: 'bridge', accents: false }), 'the choice outlives a reload')
  check(errors.length === 0, `no page errors (${errors.join('; ')})`)

  const blocked = await ctx.newPage()
  const blockedErrors = []
  blocked.on('pageerror', (e) => blockedErrors.push(String(e)))
  await blocked.route('**/__glow-blocked__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS(true) }))
  await blocked.goto(`${server.url}/__glow-blocked__`)
  await blocked.waitForFunction(() => window.__ready, null, { timeout: 15000 })
  await blocked.evaluate(() => window.__glow.set({ glow: true }))
  check(await blocked.evaluate(() => window.__glow.prefs.glow === true) && blockedErrors.length === 0, `with storage blocked the page opens on the defaults and a choice holds for the visit (${blockedErrors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}
if (failures.length) { console.log(`car-glow-ui: ${failures.length} failed`); process.exit(1) }
console.log('car-glow-ui: ok')
