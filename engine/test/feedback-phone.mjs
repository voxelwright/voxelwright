// The bug report across desktop and phone (#1274, #1338): global modal HUD suppression (`data-vx-modal-open="1"`),
// `visualViewport` keyboard detection (`data-vx-kbd="1"` below 0.72 * innerHeight), portrait 56 px thumbnail bar,
// landscape 44/56 split vs 2-row inline composer, unconditional >= 16 px input, focus trap, and clean teardown.
// In headless Chrome with no GPU: the real page/feedback.ts under page/index.html's styles, over a stand-in
// minimap and HUD.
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
<html data-hud><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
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
  const recorder = { snapshotSync: () => trace, captureCanvas: async () => shot.toDataURL(), pickAt: async () => ({ geo: { tile: '0/208_265', latLon: [37.799172, -122.408384], street: 'Columbus Ave · 626 Vallejo Street · Washington Square' }, nearVehicle: { name: 'City service truck' } }), submitFeedback: async () => ({ sent: true }), report: async () => ({ sent: true, payload: trace }), feedbackEndpoint: '/x' }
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
  // ── 1. Desktop modal verification (1280 x 720, pointer: fine) ──
  {
    console.log('\nDesktop (1280 x 720)')
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, hasTouch: false, isMobile: false })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { console.error('pageerror:', e); errors.push(String(e)) })
    await page.route('**/__feedback-phone__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__feedback-phone__`)
    await page.waitForFunction(() => window.__ready === true)
    await page.evaluate(() => window.__ui.open())
    await page.waitForSelector('[data-panel="feedback"] .fb-shot:not([hidden])')

    const desk = await page.evaluate(() => {
      const panel = document.querySelector('[data-panel="feedback"]')
      const card = panel.querySelector('.fb-card')
      const input = panel.querySelector('textarea.fb-text')
      const shot = panel.querySelector('.fb-shot-wrap')
      const sb = shot.getBoundingClientRect()
      const cb = card.getBoundingClientRect()
      const h2 = panel.querySelector('h2')
      const labels = [...panel.querySelectorAll('.fb-cats .fb-cat-txt')]
      const frame = panel.querySelector('.fb-shot-frame').getBoundingClientRect()
      const port = panel.querySelector('.fb-shot-port')
      return {
        modalAttr: document.documentElement.dataset.vxModalOpen ?? null,
        kbdAttr: document.documentElement.dataset.vxKbd ?? null,
        minimapOpacity: Number(getComputedStyle(document.querySelector('#minimap')).opacity),
        minimapVisibility: getComputedStyle(document.querySelector('#minimap')).visibility,
        fontPx: parseFloat(getComputedStyle(input).fontSize),
        cardW: cb.width,
        shotH: sb.height,
        titleUntruncated: Boolean(h2 && h2.scrollWidth <= h2.clientWidth + 1),
        catsSingleLine: labels.length === 3 && labels.every(el => {
          const range = document.createRange()
          range.selectNodeContents(el)
          const key = el.closest('button').getBoundingClientRect()
          const lines = range.getClientRects()
          return lines.length === 1 && lines[0].left >= key.left && lines[0].right <= key.right
            && lines[0].top >= key.top && lines[0].bottom <= key.bottom
        }),
        uncropped: Math.abs(frame.width / frame.height - 16 / 9) < .01 &&
          port.scrollHeight >= Math.floor(frame.height) && getComputedStyle(port).overflowY === 'auto',
        focused: document.activeElement?.tagName,
      }
    })
    check(desk.modalAttr === '1' && desk.kbdAttr === null, `desktop sets data-vx-modal-open="1" without data-vx-kbd (modal=${desk.modalAttr}, kbd=${desk.kbdAttr})`)
    check(desk.minimapOpacity === 0 && desk.minimapVisibility === 'hidden', `desktop hides #minimap cleanly (opacity=${desk.minimapOpacity}, visibility=${desk.minimapVisibility})`)
    check(desk.fontPx >= 16, `desktop input font-size is ${desk.fontPx}px (>= 16px)`)
    check(desk.cardW >= 500 && desk.shotH >= 200 && desk.titleUntruncated && desk.catsSingleLine, `desktop modal and category labels fit without wrapping (${Math.round(desk.cardW)}px card, ${Math.round(desk.shotH)}px viewfinder, titleOk=${desk.titleUntruncated}, catsOk=${desk.catsSingleLine})`)
    check(desk.uncropped && desk.shotH === 282, 'recessed monitor preserves access to the entire 16:9 capture')
    check(desk.focused === 'TEXTAREA', `desktop focuses note input on open (${desk.focused})`)

    const note = page.locator('textarea.fb-text')
    await note.fill('First line')
    await note.press('Shift+Enter')
    await page.keyboard.insertText('Second line')
    check(await note.isVisible() && await note.inputValue() === 'First line\nSecond line',
      'Shift+Enter inserts a line break and keeps the draft open')
    await note.fill('')

    // Click viewfinder -> places Vermilion reticle
    const wrapBox = await page.locator('[data-panel="feedback"] .fb-shot-wrap').boundingBox()
    await page.locator('[data-panel="feedback"] .fb-shot-wrap').click({ position: { x: Math.round(wrapBox.width * 0.6), y: Math.round(wrapBox.height * 0.45) } })
    const pinned = await page.evaluate(() => !document.querySelector('[data-panel="feedback"] .fb-pin')?.hidden)
    check(pinned, 'desktop click places Vermilion reticle on viewfinder')
    check(await page.locator('.fb-cats button').first().getAttribute('aria-pressed') === 'true',
      'pinning lights the category that will be sent')
    await page.waitForFunction(() => document.querySelector('.fb-meta-full').textContent.includes('Vallejo'))
    const diagnostic = await page.locator('.fb-meta').evaluate(el => {
      const location = el.querySelector('.fb-meta-place')
      return el.scrollWidth <= el.clientWidth + 1 && el.textContent.includes('anomalies') &&
        location?.title.includes('City service truck') && location.scrollWidth > location.clientWidth
    })
    check(diagnostic, 'long place descriptions preserve the visible frame and anomaly counts')
    const port = page.locator('.fb-shot-port')
    for (const end of ['top', 'bottom']) {
      await port.evaluate((el, end) => { el.scrollTop = end === 'top' ? 0 : el.scrollHeight }, end)
      const rect = await port.boundingBox()
      await page.mouse.click(rect.x + rect.width / 2, rect.y + (end === 'top' ? 4 : rect.height - 4))
      const y = await page.locator('.fb-pin').evaluate(el => parseFloat(el.style.top))
      check(end === 'top' ? y < 2 : y > 98, 'reticle maps to the ' + end + ' edge of the original screenshot')
    }
    if (shots) await page.screenshot({ path: `${shots}/1280x720-desktop.png` })

    // Focus trap: Tab from last focusable button stays inside dialog
    await page.locator('[data-panel="feedback"] button.go').focus()
    await page.keyboard.press('Tab')
    const trappedForward = await page.evaluate(() => Boolean(document.querySelector('[data-panel="feedback"] .fb-card')?.contains(document.activeElement)))
    check(trappedForward, 'desktop Tab focus trap wraps inside dialog')

    // Escape closes & cleans up attributes
    await page.keyboard.press('Escape')
    const afterDesk = await page.evaluate(() => ({
      open: window.__ui.isOpen,
      modalAttr: document.documentElement.dataset.vxModalOpen ?? null,
      kbdAttr: document.documentElement.dataset.vxKbd ?? null,
      minimapOpacity: Number(getComputedStyle(document.querySelector('#minimap')).opacity),
      inert: document.querySelectorAll('[inert]').length,
    }))
    check(!afterDesk.open && afterDesk.modalAttr === null && afterDesk.kbdAttr === null && afterDesk.minimapOpacity === 1 && afterDesk.inert === 0, 'Escape closes desktop modal and clears data-vx-modal-open and inert')
    await ctx.close()
  }

  // ── 2. Mobile Portrait & Landscape + visualViewport keyboard modes ──
  for (const screen of SCREENS) {
    console.log(`\n${screen.name} (${screen.width} x ${screen.height})`)
    const ctx = await browser.newContext({ viewport: { width: screen.width, height: screen.height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => { console.error('pageerror:', e); errors.push(String(e)) })
    await page.route('**/__feedback-phone__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
    await page.goto(`${server.url}/__feedback-phone__`)
    await page.waitForFunction(() => window.__ready === true)
    await page.evaluate(() => window.__ui.open())
    await page.waitForSelector('[data-panel="feedback"] .fb-shot:not([hidden])')

    const look = (offsetTop, visible) => page.evaluate(({ offsetTop, visible }) => {
      const panel = document.querySelector('[data-panel="feedback"]')
      const card = panel.querySelector('.fb-card')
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
      const visibility = (sel) => getComputedStyle(document.querySelector(sel)).visibility
      const inputEl = panel.querySelector('textarea.fb-text')
      return {
        modalAttr: document.documentElement.dataset.vxModalOpen ?? null,
        kbdAttr: document.documentElement.dataset.vxKbd ?? null,
        panelKbdAttr: panel.dataset.vxKbd ?? null,
        fontPx: inputEl ? parseFloat(getComputedStyle(inputEl).fontSize) : 0,
        shotCapHidden: (panel.querySelector('.fb-shot-cap')?.getClientRects().length ?? 0) === 0,
        cardScrollOk: card.scrollHeight <= card.clientHeight + 1,
        cardBox: box(card),
        meta: seen('.fb-meta'), inert: ['#minimap', '[data-panel="drive-hud"]'].every((sel) => document.querySelector(sel).closest('[inert]') !== null), inertSelf: panel.closest('[inert]') !== null,
        panel: box(panel), minimap: opacity('#minimap'), minimapVis: visibility('#minimap'), drive: opacity('[data-panel="drive-hud"]'),
        title: seen('h2'), shot: seen('.fb-shot-wrap'), cats: seen('.fb-cats'), input: seen('textarea.fb-text'), send: seen('.fb-row .go'),
        cancel: seen('.fb-row button.fb-cancel:not([hidden]), .fb-close:not([hidden])'),
        closeBtn: seen('.fb-close'),
        focused: document.activeElement?.tagName,
      }
    }, { offsetTop, visible })

    const open = await look(0, screen.height)
    check(Math.abs(open.panel.width - screen.width) < 1 && Math.abs(open.panel.height - screen.height) < 1 && open.panel.top === 0, `it is the whole screen (${Math.round(open.panel.width)} x ${Math.round(open.panel.height)})`)
    check(open.modalAttr === '1' && open.kbdAttr === null, `data-vx-modal-open="1" set and data-vx-kbd unset before keyboard (${open.modalAttr}, ${open.kbdAttr})`)
    check(open.minimap === 0 && open.minimapVis === 'hidden' && open.drive === 0, `the minimap and the HUD are put away (opacity ${open.minimap}, ${open.minimapVis}, ${open.drive})`)
    for (const part of ['title', 'shot', 'cats', 'input', 'send', 'cancel']) check(open[part].ok, `${part} in sight (${open[part].ok ? 'clear' : open[part].why})`)
    check(open.fontPx >= 16, `input font-size is ${open.fontPx}px (>= 16px)`)
    check(open.meta.ok && open.meta.box.height >= 12, `with no keyboard up, what will be sent can be read (${open.meta.ok ? `${Math.round(open.meta.box.height)} px of it` : open.meta.why})`)
    check(open.inert && !open.inertSelf, 'the minimap and the HUD are out of reach of the Tab key, the report is not')
    check(open.shot.box?.height >= 90 && open.shot.box?.width >= 150, `the picture is big enough to point at (${Math.round(open.shot.box?.width)} x ${Math.round(open.shot.box?.height)})`)
    check(open.focused !== 'TEXTAREA', `the keyboard is not raised before the line is tapped (focus on ${open.focused})`)
    if (screen.width > screen.height) {
      const ratio = open.shot.box.width / open.cardBox.width
      check(open.shot.box.right <= open.input.box.left + 1 && ratio > 0.36 && ratio < 0.50 && open.cardScrollOk, `landscape closed uses 44/56 2-col split with zero vertical scroll (shotRatio=${ratio.toFixed(2)}, scrollOk=${open.cardScrollOk})`)
    }
    if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-open.png` })

    // Verify exact 0.72 * innerHeight threshold for data-vx-kbd="1"
    await page.evaluate((h) => window.__keyboard(h, 0), Math.ceil(screen.height * 0.73))
    const justAbove = await page.evaluate(() => document.documentElement.dataset.vxKbd ?? null)
    await page.evaluate((h) => window.__keyboard(h, 0), Math.floor(screen.height * 0.71))
    const justBelow = await page.evaluate(() => document.documentElement.dataset.vxKbd ?? null)
    check(justAbove === null && justBelow === '1', `data-vx-kbd="1" triggers strictly below 0.72 * innerHeight (0.73->${justAbove}, 0.71->${justBelow})`)
    await page.evaluate((h) => window.__keyboard(h, 0), screen.height)

    // Pin a spot on the viewfinder before opening keyboard
    await page.locator('[data-panel="feedback"] .fb-shot-wrap').tap()
    const pinnedBeforeKbd = await page.evaluate(() => !document.querySelector('[data-panel="feedback"] .fb-pin')?.hidden)
    check(pinnedBeforeKbd, 'tapping viewfinder places Vermilion reticle')

    // The line tapped and the keyboard up; once with the page as it was, once scrolled up by the browser to show it.
    await page.locator('[data-panel="feedback"] textarea.fb-text').tap()
    for (const offsetTop of [0, 40]) {
      await page.evaluate(([h, t]) => window.__keyboard(h, t), [screen.keyboard, offsetTop])
      const up = await look(offsetTop, screen.keyboard)
      const where = `keyboard up, ${screen.keyboard} px to see${offsetTop ? `, scrolled ${offsetTop}` : ''}`
      check(up.kbdAttr === '1' && up.panelKbdAttr === '1', `${where}: data-vx-kbd="1" set`)
      check(up.shotCapHidden, `${where}: viewfinder caption hidden in compact keyboard thumbnail`)
      check(up.fontPx >= 16, `${where}: input font-size stays ${up.fontPx}px (>= 16px)`)
      check(up.input.ok, `${where}: the line is in sight (${up.input.ok ? 'clear' : up.input.why})`)
      check(up.send.ok && up.cancel.ok, `${where}: Send and Cancel/Close are in sight (${up.send.ok ? 'clear' : up.send.why}; ${up.cancel.ok ? 'clear' : up.cancel.why})`)
      check(up.shot.ok, `${where}: thumbnail is in sight (${up.shot.ok ? `${Math.round(up.shot.box?.width)}x${Math.round(up.shot.box?.height)}` : up.shot.why})`)
      check(up.input.box?.width >= 150 && up.input.box?.height >= 40, `${where}: the line is wide enough to read what is typed (${Math.round(up.input.box?.width)} x ${Math.round(up.input.box?.height)})`)
      if (screen.height > screen.width) {
        check(Math.abs(up.shot.box.height - 56) <= 1.5, `${where}: portrait collapses viewfinder to 56 px thumbnail bar (${up.shot.box.height.toFixed(1)} px)`)
      } else {
        check(up.title.ok && up.cats.ok && up.closeBtn.ok && up.title.box.bottom <= up.input.box.top + 1, `${where}: landscape collapses to 2-row inline composer pinned to visualViewport`)
      }
      if (shots) await page.screenshot({ path: `${shots}/${screen.width}x${screen.height}-keyboard-${offsetTop}.png`, clip: { x: 0, y: offsetTop, width: screen.width, height: screen.keyboard } })
    }

    // Android (`interactive-widget=resizes-content`): `innerHeight` shrinks together with the visual viewport.
    await page.locator('[data-panel="feedback"] textarea.fb-text').focus()
    await page.setViewportSize({ width: screen.width, height: screen.keyboard })
    await page.evaluate((h) => window.__keyboard(h, 0), screen.keyboard)
    const resized = await look(0, screen.keyboard)
    check(resized.kbdAttr === '1' && resized.send.ok, `keyboard up with innerHeight shrunk too: data-vx-kbd set, Send in sight (${resized.kbdAttr}, ${resized.send.ok ? 'clear' : resized.send.why})`)
    await page.setViewportSize({ width: screen.width, height: screen.height })
    await page.evaluate((h) => window.__keyboard(h, 0), screen.height)

    // Portrait: tapping collapsed thumbnail bar blurs input so keyboard dismisses and full viewfinder re-expands
    if (screen.height > screen.width) {
      await page.evaluate(([h]) => window.__keyboard(h, 0), [screen.keyboard])
      await page.locator('[data-panel="feedback"] .fb-shot-wrap').tap()
      const blurred = await page.evaluate(() => document.activeElement?.tagName !== 'TEXTAREA')
      await page.evaluate((h) => window.__keyboard(h, 0), screen.height)
      const expanded = await look(0, screen.height)
      check(blurred && expanded.kbdAttr === null && expanded.shot.box.height >= 90, `portrait tapping collapsed thumbnail blurs input and re-expands viewfinder (blurred=${blurred}, shotH=${Math.round(expanded.shot.box.height)})`)
    } else {
      await page.evaluate((h) => window.__keyboard(h, 0), screen.height)
    }

    await page.locator('[data-panel="feedback"] .fb-row button.fb-cancel:not([hidden])').tap()
    const after = await page.evaluate(() => ({
      open: window.__ui.isOpen,
      minimap: Number(getComputedStyle(document.querySelector('#minimap')).opacity),
      minimapVis: getComputedStyle(document.querySelector('#minimap')).visibility,
      modalAttr: document.documentElement.dataset.vxModalOpen ?? null,
      kbdAttr: document.documentElement.dataset.vxKbd ?? null,
      cls: document.documentElement.classList.contains('feedback-open'),
      inert: document.querySelectorAll('[inert]').length,
    }))
    check(!after.open && after.minimap === 1 && after.minimapVis === 'visible' && after.modalAttr === null && after.kbdAttr === null && !after.cls && after.inert === 0, `closed, the minimap is back (opacity ${after.minimap}) and all modal/kbd state & inert are cleaned up`)

    // A tablet with a keyboard: F8 was the last thing used, so what is typed next goes into the line.
    await page.evaluate(() => { window.__input.device = 'keys'; return window.__ui.open() })
    const typed = await page.evaluate(() => document.activeElement?.tagName)
    check(typed === 'TEXTAREA', `opened from a keyboard, the line has the focus (focus on ${typed})`)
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
