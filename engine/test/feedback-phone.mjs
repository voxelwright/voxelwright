// The bug report on a phone (#1274): the whole screen, nothing of the game over it, and the line and its keys in sight
// above the keyboard, upright and on its side. The owner could not type on an iPhone held sideways, and the minimap lay
// on the title. In headless Chrome with no GPU: the real page/feedback.ts under page/index.html's styles, over a stand-in
// minimap and HUD. An iPhone's keyboard does not change the page's height, only what `visualViewport` says can be seen,
// so the keyboard here is a `visualViewport` that shrinks.
//
//   node test/feedback-phone.mjs [--shots <dir>]
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { arg, here, serve } from './kit.mjs'

const shots = arg('shots', null)
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const styles = [...readFileSync(join(here, 'page', 'index.html'), 'utf8').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
const HARNESS = `<!doctype html>
<html data-hud><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>${styles}</style></head>
<body>
<canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<div id="minimap" style="position:fixed;left:14px;top:14px;width:104px;height:66px;z-index:50;background:#fa0;display:block;opacity:1"></div>
<div id="over"><div data-panel="drive-hud" style="position:fixed;right:10px;top:10px;width:120px;height:50px;background:#0af;display:block;visibility:visible">97</div></div>
<script type="module">
  // The keyboard, as an iPhone tells of it.
  const vv = new EventTarget()
  vv.height = innerHeight; vv.width = innerWidth; vv.offsetTop = 0; vv.offsetLeft = 0; vv.scale = 1
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
  window.__keyboard = (height, offsetTop = 0) => { vv.height = height; vv.offsetTop = offsetTop; vv.dispatchEvent(new Event('resize')) }
  const { feedbackUi } = await import('/page/feedback.ts')
  const over = document.getElementById('over')
  const hud = { panel: (name) => { const d = document.createElement('div'); d.dataset.panel = name; over.append(d); return d }, notice: () => {}, line: { take: () => {} } }
  const input = window.__input = { push: () => () => {}, always: () => () => {} }
  const shot = document.createElement('canvas'); shot.width = 960; shot.height = 540
  const g = shot.getContext('2d'); g.fillStyle = '#357'; g.fillRect(0, 0, 960, 540)
  const trace = { sessionId: 's', keyframes: [{ pose: [52095, 30, 66340], mode: 'foot' }], anomalies: [] }
  const recorder = { snapshotSync: () => trace, captureCanvas: async () => shot.toDataURL(), pickAt: async () => ({ geo: { tile: '0/208_265', latLon: [37.799172, -122.408384], street: 'Columbus Ave' } }), submitFeedback: async () => ({ sent: true }), report: async () => ({ sent: true, payload: trace }), feedbackEndpoint: '/x' }
  window.__ui = feedbackUi({ hud, input, recorder })
  window.__ready = true
</script></body></html>`

const SCREENS = [
  // [name, viewport, visible height with the keyboard up (IMG_7121 and IMG_7122 of the report, in CSS px)]
  { name: 'iPhone upright', width: 390, height: 750, keyboard: 380 },
  { name: 'iPhone on its side', width: 844, height: 335, keyboard: 85 },
  { name: 'small phone upright', width: 375, height: 560, keyboard: 270 },
]

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  for (const screen of SCREENS) {
    console.log(`\n${screen.name} (${screen.width} x ${screen.height})`)
    const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.route('**/__feedback-phone__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__feedback-phone__`)
    await page.waitForFunction(() => window.__ready === true)
    await page.evaluate(() => window.__ui.open())
    await page.waitForSelector('[data-panel="feedback"] .fb-shot:not([hidden])')

    const look = (offsetTop, visible) => page.evaluate(({ offsetTop, visible }) => {
      const panel = document.querySelector('[data-panel="feedback"]')
      const box = (el) => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } }
      // Seen: laid out, inside what can be seen, and what a finger on its middle would meet.
      const seen = (sel) => {
        const el = panel.querySelector(sel)
        if (!el || !el.getClientRects().length) return { ok: false, why: 'not laid out' }
        const b = box(el)
        if (b.top < offsetTop - 0.5 || b.bottom > offsetTop + visible + 0.5 || b.left < -0.5 || b.right > innerWidth + 0.5) return { ok: false, why: `at ${Math.round(b.left)},${Math.round(b.top)}-${Math.round(b.right)},${Math.round(b.bottom)}` }
        const hit = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)
        return { ok: hit === el || el.contains(hit), why: `under ${hit?.className || hit?.id || hit?.tagName}`, box: b }
      }
      const opacity = (sel) => Number(getComputedStyle(document.querySelector(sel)).opacity)
      return {
        meta: seen('.fb-meta'), inert: ['#minimap', '[data-panel="drive-hud"]'].every((sel) => document.querySelector(sel).closest('[inert]') !== null), inertSelf: panel.closest('[inert]') !== null,
        panel: box(panel), minimap: opacity('#minimap'), drive: opacity('[data-panel="drive-hud"]'),
        title: seen('h2'), shot: seen('.fb-shot-wrap'), input: seen('input.fb-text'), send: seen('.fb-row .go'), cancel: seen('.fb-row button:not(.go):not([hidden])'),
        focused: document.activeElement?.tagName,
      }
    }, { offsetTop, visible })

    const open = await look(0, screen.height)
    check(Math.abs(open.panel.width - screen.width) < 1 && Math.abs(open.panel.height - screen.height) < 1 && open.panel.top === 0, `it is the whole screen (${Math.round(open.panel.width)} x ${Math.round(open.panel.height)})`)
    check(open.minimap === 0 && open.drive === 0, `the minimap and the HUD are put away (opacity ${open.minimap}, ${open.drive})`)
    for (const part of ['title', 'shot', 'input', 'send', 'cancel']) check(open[part].ok, `${part} in sight (${open[part].ok ? 'clear' : open[part].why})`)
    check(open.meta.ok && open.meta.box.height >= 12, `with no keyboard up, what will be sent can be read (${open.meta.ok ? `${Math.round(open.meta.box.height)} px of it` : open.meta.why})`)
    check(open.inert && !open.inertSelf, 'the minimap and the HUD are out of reach of the Tab key, the report is not')
    check(open.shot.box?.height >= 90 && open.shot.box?.width >= 150, `the picture is big enough to point at (${Math.round(open.shot.box?.width)} x ${Math.round(open.shot.box?.height)})`)
    check(open.focused !== 'INPUT', `the keyboard is not raised before the line is tapped (focus on ${open.focused})`)
    if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-open.png` })

    // The line tapped and the keyboard up; once with the page as it was, once scrolled up by the browser to show it.
    await page.locator('[data-panel="feedback"] input.fb-text').tap()
    for (const offsetTop of [0, 40]) {
      await page.evaluate(([h, t]) => window.__keyboard(h, t), [screen.keyboard, offsetTop])
      const up = await look(offsetTop, screen.keyboard)
      const where = `keyboard up, ${screen.keyboard} px to see${offsetTop ? `, scrolled ${offsetTop}` : ''}`
      check(up.input.ok, `${where}: the line is in sight (${up.input.ok ? 'clear' : up.input.why})`)
      check(up.send.ok && up.cancel.ok, `${where}: Send and Cancel are in sight (${up.send.ok ? 'clear' : up.send.why}; ${up.cancel.ok ? 'clear' : up.cancel.why})`)
      check(up.input.box?.width >= 150 && up.input.box?.height >= 40, `${where}: the line is wide enough to read what is typed (${Math.round(up.input.box?.width)} x ${Math.round(up.input.box?.height)})`)
      if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-keyboard-${offsetTop}.png`, clip: { x: 0, y: offsetTop, width: screen.width, height: screen.keyboard } })
    }
    await page.evaluate((h) => window.__keyboard(h, 0), screen.height)
    await page.locator('[data-panel="feedback"] .fb-row button:not(.go):not([hidden])').tap()
    const after = await page.evaluate(() => ({ open: window.__ui.isOpen, minimap: Number(getComputedStyle(document.querySelector('#minimap')).opacity), cls: document.documentElement.classList.contains('feedback-open'), inert: document.querySelectorAll('[inert]').length }))
    check(!after.open && after.minimap === 1 && !after.cls && after.inert === 0, `closed, the minimap is back (opacity ${after.minimap}) and nothing is left inert (${after.inert})`)
    // A tablet with a keyboard: F8 was the last thing used, so what is typed next goes into the line.
    await page.evaluate(() => { window.__input.device = 'keys'; return window.__ui.open() })
    const typed = await page.evaluate(() => document.activeElement?.tagName)
    check(typed === 'INPUT', `opened from a keyboard, the line has the focus (focus on ${typed})`)
    await ctx.close()
  }
} finally {
  await browser.close()
  server.stop()
}
check(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`)
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1) }
console.log('\nall passed')
process.exit(0)
