// The full map's destination card and the minimap indoors (page/minimap.ts), under real presses in headless Chrome with
// no GPU and no world: the real module over a town map made in the page, a GPU device that does nothing.
//   - a press on the map sets the GPS route at once: there is no Set Route button, and nothing to confirm (#1300);
//   - the card has two controls, × and Fast Travel, and only Fast Travel's press travels (#1300);
//   - the card does not drag: no handle, and pulling it down leaves it and its route where they were (#1300);
//   - standing in a shop puts no store floorplan or "STORE RADAR" label on the minimap, even with a shop's floorplan
//     handed to it (#1295).
//
//   node test/map-card.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html data-hud class="arrived"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; background: #223 } [hidden] { display: none !important }</style></head>
<body>
<script type="module">
  // No GPU: every call on the device is taken and does nothing, and no canvas gives a WebGPU context.
  for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[name] ??= new Proxy({}, { get: () => 1 })
  const nothing = new Proxy(function () {}, {
    get: (_, key) => key === 'then' ? undefined : String(key).endsWith('Async') ? () => Promise.resolve(nothing) : nothing,
    apply: () => nothing,
  })
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === 'webgpu' ? null : getContext.call(this, kind, ...rest) }
  const written = window.__written = []
  const fillText = CanvasRenderingContext2D.prototype.fillText
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) { written.push(String(text)); return fillText.call(this, text, ...rest) }

  const { createMapSystem } = await import('/page/minimap.ts')
  const { buildTownMap } = await import('/page/nav-data.ts')
  const town = buildTownMap({ ground_at: () => 50, feet_at: () => 50, top_at: () => 4, paving_at: () => 1 }, 0, 0)
  const visits = window.__visits = []
  const map = window.__map = createMapSystem({
    device: nothing, format: 'bgra8unorm',
    input: { push: () => () => {} }, hud: { notice() {} },
    day: () => 1, engaged: () => true, paused: () => false,
    player: () => ({ x: 0, y: 6, z: 0, yaw: 0, speed: 0, driving: false, flying: false, drifting: false, slip: 0 }),
    onVisit: (x, z, name) => { visits.push({ x, z, name }) },
    // A shop's floorplan, as the interiors give one. The minimap has no use for it.
    interior: () => ({ widthM: 12, depthM: 14, playerX: 6, playerZ: 3, playerYaw: 0, storeName: 'Corner Market', fixtures: [{ x: 4, z: 6, hw: 1, hd: 2, kind: 'aisle' }], targets: [], exitX: 6, exitZ: 0 }),
  })
  map.setMapData(town)
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
const open = async (options) => {
  const ctx = await browser.newContext(options)
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.route('**/__map-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await p.goto(`${server.url}/__map-harness__`)
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 })
  return p
}

const state = (p) => p.evaluate(() => {
  const card = document.querySelector('#world-map .wm-route-card')
  const box = card.getBoundingClientRect()
  return {
    destination: window.__map.destination,
    routeM: Math.round(window.__map.route?.totalM ?? 0),
    shown: card.checkVisibility(),
    buttons: [...card.querySelectorAll('button')].filter((b) => b.checkVisibility()).map((b) => b.textContent.trim()),
    handle: !!card.querySelector('.wm-sheet-grab, [class*="grab"]'),
    words: card.innerText,
    box: [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)],
    visits: window.__visits.length,
  }
})

try {
  for (const [what, options, at] of [
    ['desk 1280 x 720', { viewport: { width: 1280, height: 720 } }, [820, 300]],
    ['upright phone 390 x 844', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }, [200, 360]],
  ]) {
    console.log(`\n${what}`)
    const p = await open(options)

    // ── In a shop, with the full map closed ──
    await p.evaluate(async () => {
      for (let i = 0; i < 6; i++) { window.__map.frame(0.05); await new Promise((r) => setTimeout(r, 40)) }
    })
    const indoors = await p.evaluate(() => ({ w: document.querySelector('#minimap').clientWidth, radar: window.__written.filter((t) => /STORE|CHECKOUT/.test(t)) }))
    check(indoors.w >= 96 && indoors.radar.length === 0, `in a shop the minimap (${indoors.w} px wide) writes no store label (${JSON.stringify(indoors.radar.slice(0, 2))})`)

    // ── A press on the map ──
    await p.evaluate(() => window.__map.toggle(true))
    await p.waitForTimeout(350)
    const before = await state(p)
    check(!before.destination && !before.shown, 'the map opens with no destination and no card')
    await p.mouse.click(...at)
    await p.waitForTimeout(350)
    const set = await state(p)
    check(!!set.destination && set.routeM > 0 && set.shown, `one press sets the GPS route at once (${set.destination?.name}, ${set.routeM} m)`)
    check(JSON.stringify(set.buttons) === JSON.stringify(['×', 'Fast Travel']), `the card's controls are × and Fast Travel (${JSON.stringify(set.buttons)})`)
    check(!/set route|swipe/i.test(set.words), `the card asks for no Set Route and speaks of no swipe (${JSON.stringify(set.words)})`)
    check(set.visits === 0, 'setting a route travels nowhere')

    // ── The card does not drag ──
    check(!set.handle, 'the card has no drag handle')
    const [x, y, w] = set.box
    await p.mouse.move(x + w / 2, y + 6)
    await p.mouse.down()
    await p.mouse.move(x + w / 2, y + 200, { steps: 8 })
    const held = await state(p)
    await p.mouse.up()
    await p.waitForTimeout(300)
    const pulled = await state(p)
    check(JSON.stringify(held.box) === JSON.stringify(set.box) && JSON.stringify(pulled.box) === JSON.stringify(set.box) && !!pulled.destination,
      `pulling the card down moves nothing and keeps the route (${JSON.stringify(set.box)}, held ${JSON.stringify(held.box)}, after ${JSON.stringify(pulled.box)})`)

    // ── Its two controls ──
    await p.click('#world-map .wm-clear')
    const cleared = await state(p)
    check(!cleared.destination && !cleared.shown && cleared.visits === 0, '× clears the route and puts the card away')
    await p.mouse.click(...at)
    await p.waitForTimeout(350)
    await p.click('#world-map .wm-visit')
    const travelled = await state(p)
    check(travelled.visits === 1 && !(await p.evaluate(() => window.__map.open)), `Fast Travel's press travels, once (${travelled.visits}), and closes the map`)
    await p.context().close()
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} catch (e) {
  check(false, e.message)
} finally {
  await browser.close()
  server.close?.()
  server.stop?.()
}
console.log(failures.length ? `\nmap-card: ${failures.length} failed` : '\nmap-card: ok')
process.exit(failures.length ? 1 : 0)
