// The page under the game never magnifies: a pinch on the picture, on a key or in a scrolling panel leaves the browser's
// scale at 1, while a panel still scrolls under a finger and the game still hears the wheel.
//
//   node test/page-zoom.mjs
//
// Real index.html (without the game's script) and page-zoom.ts in headless Chromium as a phone, pinched with raw touches.
// iOS Safari ignores the viewport's limits and drops the body's touch-action at each scrolling panel, so the `safari`
// page goes without both and the rule on every element must hold alone. WebKit itself does not run here: its pinch
// events are dispatched by hand, which proves the handler, not iOS.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { here, serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const ENTRY = '<script type="module" src="/games/voxels-world/places/sf/client.ts"></script>'
const LIMITS = ' maximum-scale=1, user-scalable=no,'
const CSS = ':where(body *) { touch-action: pan-x pan-y; }'
const ROOT = 'overscroll-behavior: none; touch-action: none;'
const source = readFileSync(join(here, 'page/index.html'), 'utf8')
for (const part of [ENTRY, LIMITS, ROOT, CSS]) if (!source.includes(part)) throw new Error(`page/index.html no longer holds ${part}`)
const shell = source.replace(ENTRY, `
<div id="list" style="position:fixed;left:20px;top:200px;width:300px;height:300px;overflow:auto;z-index:99"><button id="key" style="display:block;width:280px;height:1200px">Key</button></div>
<script type="module">
  import { blockPageZoom } from '/page/page-zoom.ts'
  window.__heard = 0
  addEventListener('wheel', () => { window.__heard++ }, { passive: true })
  window.__off = blockPageZoom()
</script>`)
const safari = shell.replace(LIMITS, '').replace(ROOT, 'overscroll-behavior: none;')
const PAGES = { built: shell, safari, bare: safari.replace(CSS, '') }

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []

const open = async (name, options) => {
  const context = await browser.newContext(options)
  const page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/__page_zoom__', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGES[name] }))
  await page.goto(`${server.url}/__page_zoom__`)
  await page.waitForFunction(() => Boolean(window.__off))
  return { context, page, cdp: await context.newCDPSession(page) }
}
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
/** Raw touches, a frame apart, so Chromium recognises the gesture itself (its synthesised gestures do nothing headless). */
const STEPS = [...Array(15).keys()]
const touch = async ({ page, cdp }, frames) => {
  for (const [i, points] of frames.entries()) {
    await cdp.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart', touchPoints: points.map(([x, y], id) => ({ x, y, id })) })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await page.waitForTimeout(300)
}
const scaleAfterPinch = async (on, x, y) => {
  await touch(on, STEPS.map((i) => [[x, y - 20 - i * 6], [x, y + 20 + i * 6]]))
  return on.page.evaluate(() => visualViewport.scale)
}

try {
  // The detector first: with no guard the pinch in the panel must zoom, or the rest proves nothing.
  const bare = await open('bare', PHONE)
  const was = await scaleAfterPinch(bare, 170, 350)
  check(was > 1.2, `without the guards a pinch in a panel zooms the page (scale ${was.toFixed(2)})`)
  await bare.context.close()

  for (const name of ['built', 'safari']) {
    const phone = await open(name, PHONE)
    for (const [where, x, y] of [['the picture', 195, 650], ['a key in a scrolling panel', 170, 350]]) {
      const scale = await scaleAfterPinch(phone, x, y)
      check(scale === 1, `${name}: a pinch on ${where} leaves the page alone (scale ${scale.toFixed(2)})`)
    }
    await touch(phone, STEPS.map((i) => [[170, 420 - i * 12]]))
    const scrolled = await phone.page.evaluate(() => document.getElementById('list').scrollTop)
    check(scrolled > 50, `${name}: a finger still scrolls the panel (${Math.round(scrolled)} px)`)
    await phone.context.close()
  }

  const desk = await open('built', { viewport: { width: 1280, height: 800 } })
  const got = await desk.page.evaluate(() => {
    const send = (e) => { document.querySelector('canvas').dispatchEvent(e); return e.defaultPrevented }
    const on = { bubbles: true, cancelable: true }
    const out = {
      pinch: send(new WheelEvent('wheel', { ...on, ctrlKey: true, deltaY: 5 })), wheel: send(new WheelEvent('wheel', { ...on, deltaY: 5 })), heard: window.__heard,
      start: send(new Event('gesturestart', on)), change: send(new Event('gesturechange', on)),
    }
    Object.defineProperty(visualViewport, 'scale', { configurable: true, value: 2 })
    out.wayOut = !send(new Event('gesturestart', on))
    window.__off()
    out.off = !send(new WheelEvent('wheel', { ...on, ctrlKey: true, deltaY: 5 }))
    return out
  })
  check(got.pinch && !got.wheel, 'a trackpad pinch (wheel with Ctrl) is stopped, a plain wheel is not')
  check(got.heard === 2, `the game hears both (${got.heard})`)
  check(got.start && got.change, "WebKit's pinch events are stopped")
  check(got.wayOut, 'a page already magnified can be pinched back out')
  check(got.off, 'the guard comes off')
  await desk.context.close()
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
} finally {
  await browser.close()
  server.stop()
}
if (failures.length) { console.error(`page-zoom: ${failures.length} failed`); process.exit(1) }
console.log('page-zoom: ok')
