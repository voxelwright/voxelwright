// The in-game phone is an overlay: nothing the player does to it may reach the world behind it (#1823).
//
//   node test/phone-input-overlay.mjs
//
// Real input.ts, phone.ts and AppHsm in headless Chromium with real pointer lock. A mode stands in for the world's
// primary action (a proximity "use" by a parked car, or a held tool): it counts every `use` and `pointerDown` it is
// handed. With the phone open a click on the backdrop (the world seen past it), on the phone itself and on its close
// control must give that mode nothing and must not take the pointer lock back; once the phone is shut the next
// deliberate click works as it always did (first click takes the lock, the next one is a `use`).
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; background: #181a1f; } canvas { position: fixed; inset: 0; width: 100%; height: 100%; display: block; }</style>
</head><body>
<canvas id="c"></canvas>
<script type="module">
  import { input } from '/page/input.ts'
  import { createPhone } from '/page/phone.ts'
  const canvas = document.getElementById('c')
  const controls = input(canvas)
  const hud = {
    panel(name) { const el = document.createElement('div'); el.dataset.panel = name; document.body.append(el); return el },
    notice() {}, cue() { return { remove() {} } },
  }
  const phone = createPhone({ hud, input: controls, hour: () => 12, engaged: () => true, driving: () => false, blocked: () => false })
  // The world's primary action, by a parked car: a proximity prompt that does not stop what is under it.
  const world = { uses: 0, downs: 0, ups: 0 }
  controls.push({ name: 'car-prompt', keepHeld: true, use() { world.uses++; return true }, pointerDown() { world.downs++; return false }, pointerUp() { world.ups++; return false } })
  window.__test = { phone, world, controls }
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/__phone_overlay__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__phone_overlay__`)
  await page.waitForFunction(() => Boolean(window.__test))

  const state = () => page.evaluate(() => ({ ...window.__test.world, open: window.__test.phone.open, locked: document.pointerLockElement === document.getElementById('c') }))
  const settle = () => page.waitForTimeout(150)
  const click = async (x, y) => { await page.mouse.click(x, y); await settle() }
  const backdrop = { x: 120, y: 400 } // the world past the phone: the phone sits at the right edge

  // 0. Baseline: nothing but the pointer lock first, then the world's action.
  await page.evaluate(() => { if (window.__test.phone.open) window.__test.phone.closePhone() })
  await click(backdrop.x, backdrop.y)
  let s = await state()
  check(s.locked && s.uses === 0, `first click takes the pointer lock and is not a use (locked=${s.locked}, uses=${s.uses})`)
  await click(backdrop.x, backdrop.y)
  s = await state()
  check(s.uses === 1 && s.downs === 1, `second click is the world's action (uses=${s.uses}, downs=${s.downs})`)

  // 1. Phone opened while the pointer is held, by the keyboard.
  await page.keyboard.press('ArrowUp')
  await settle()
  s = await state()
  check(s.open && !s.locked, `phone opens and lets go of the pointer (open=${s.open}, locked=${s.locked})`)
  const before = s

  // 2. Clicks on the backdrop, then a second one (the first must not have taken the lock back).
  await click(backdrop.x, backdrop.y)
  await click(backdrop.x, backdrop.y)
  await click(backdrop.x + 30, backdrop.y + 30)
  s = await state()
  check(s.uses === before.uses && s.downs === before.downs, `backdrop clicks give the world nothing (uses ${before.uses}->${s.uses}, downs ${before.downs}->${s.downs})`)
  check(!s.locked, `backdrop clicks do not take the pointer lock back behind the phone (locked=${s.locked})`)

  // 3. A click inside the phone and then on its close control.
  const panelBox = await page.evaluate(() => { const r = document.querySelector('[data-panel="phone"] .ph-chassis')?.getBoundingClientRect(); return r && { x: r.x, y: r.y, w: r.width, h: r.height } })
  check(Boolean(panelBox), 'phone chassis is on screen')
  if (panelBox) await click(panelBox.x + panelBox.w / 2, panelBox.y + panelBox.h / 2)
  s = await state()
  check(s.uses === before.uses && s.downs === before.downs && !s.locked, `a click inside the phone gives the world nothing (uses ${s.uses}, downs ${s.downs}, locked=${s.locked})`)
  const closeBtn = page.locator('[data-panel="phone"] .ph-btn-close')
  // (With the pointer locked behind the phone every event goes to the canvas: the phone could not be used at all.)
  const closed = await closeBtn.click({ timeout: 3000 }).then(() => true, () => false)
  check(closed, 'close control can be clicked')
  await settle()
  s = await state()
  check(!s.open, 'close control stows the phone')
  check(s.uses === before.uses && s.downs === before.downs, `closing replays nothing into the world (uses ${s.uses}, downs ${s.downs})`)
  check(!s.locked, `closing does not take the pointer lock (locked=${s.locked})`)

  // 3b. A press that began on the backdrop and ends after the phone is gone (Escape stows it between down and up).
  await page.keyboard.press('ArrowUp')
  await settle()
  const mid = await state()
  check(mid.open, 'phone opens again')
  await page.mouse.move(backdrop.x, backdrop.y)
  await page.mouse.down()
  await page.keyboard.press('Escape')
  await settle()
  await page.mouse.up()
  await settle()
  s = await state()
  check(!s.open && s.uses === mid.uses && s.downs === mid.downs && !s.locked, `a press begun under the phone is not the world's when it ends (open=${s.open}, uses ${mid.uses}->${s.uses}, downs ${mid.downs}->${s.downs}, locked=${s.locked})`)

  // 4. A deliberate click after closing works as ever: lock first, then use.
  await click(backdrop.x, backdrop.y)
  s = await state()
  check(s.locked && s.uses === before.uses, `after close the next click takes the lock (locked=${s.locked}, uses=${s.uses})`)
  await click(backdrop.x, backdrop.y)
  s = await state()
  check(s.uses === before.uses + 1, `and the one after is a use (${s.uses})`)

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('phone-input-overlay: ok')
