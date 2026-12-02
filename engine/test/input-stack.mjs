// The input stack under real events (#383): keys, pointer and touch go through page/input.ts in headless Chrome, with
// no GPU and no world. Each case is a fault the #359 sweep found, driven the way a player meets it:
//   - Enter or Space on a focused key presses that key, and neither opens the Make bar nor jumps nor stays held;
//   - a press a mode took ends in that mode, even when a solid mode (the wheel, the Make bar) came over it, or the
//     window was left, while it was held;
//   - a letter held with Meta (⌘ on a Mac, whose keyup the browser never sends) is let go when Meta comes up;
//   - a thumb down on the move stick keeps steering when the stick changes side under it.
//
//   node test/input-stack.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; }
  canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; touch-action: none; }
  #use { position: fixed; right: 20px; bottom: 20px; width: 60px; height: 60px; }
  #key { position: fixed; left: 20px; top: 20px; }
</style></head>
<body>
<canvas id="c"></canvas>
<button id="use" type="button">Use</button>
<button id="key" type="button">Settings key</button>
<dialog id="dlg"><button id="dlg-key" type="button">Close</button></dialog>
<script type="module">
  import { input } from '/page/input.ts'
  const canvas = document.getElementById('c')
  const controls = input(canvas, { useButton: document.getElementById('use') })
  const log = window.__log = { always: 0, keyClick: 0, dlgClick: 0, jump: 0, down: 0, up: 0, use: 0 }
  controls.push({ name: 'moving', key: (code) => { if (code === 'Space') { log.jump++; return true } return false }, use: () => { log.use++; return true } })
  controls.always('Enter', (e) => { log.always++; e.preventDefault(); return true })
  document.getElementById('key').addEventListener('click', () => { log.keyClick++ })
  document.getElementById('dlg-key').addEventListener('click', () => { log.dlgClick++ })
  let leaveFight = null
  window.__fight = (on) => { leaveFight?.(); leaveFight = on ? controls.push({ name: 'fighting', pointerDown: () => { log.down++; return true }, pointerUp: () => { log.up++; return true } }) : null }
  let leaveSolid = null
  window.__solid = (on, text = false) => { leaveSolid?.(); leaveSolid = on ? controls.push({ name: 'choosing', solid: true, text, every: true, key: () => true }) : null }
  window.__controls = controls
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, hasTouch: true })
  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__input-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__input-harness__`)
  await page.waitForFunction(() => window.__ready === true)
  const log = () => page.evaluate(() => ({ ...window.__log }))
  const held = (code) => page.evaluate((c) => window.__controls.held(c), code)

  // ── 1. Enter on a focused key presses the key, not the Make bar (#383) ──
  await page.focus('#key')
  let before = await log()
  await page.keyboard.press('Enter')
  let after = await log()
  check(after.keyClick === before.keyClick + 1 && after.always === before.always, `Enter on a focused key clicks it (+${after.keyClick - before.keyClick}) and the Make bar's Enter does not run (+${after.always - before.always})`)

  // ── 2. Space on a focused key presses it, does not jump and is not held (#383) ──
  before = await log()
  await page.keyboard.down('Space')
  const spaceHeld = await held('Space')
  await page.keyboard.up('Space')
  after = await log()
  check(after.keyClick === before.keyClick + 1 && after.jump === before.jump && !spaceHeld, `Space on a focused key clicks it (+${after.keyClick - before.keyClick}), no jump (+${after.jump - before.jump}), not held (${spaceHeld})`)

  // ── 3. Enter inside an open dialog is the dialog's (#383: drive controls, GPU-loss Reload) ──
  await page.evaluate(() => { document.getElementById('dlg').showModal(); document.getElementById('dlg-key').focus() })
  before = await log()
  await page.keyboard.press('Enter')
  after = await log()
  check(after.dlgClick === before.dlgClick + 1 && after.always === before.always, `Enter on a dialog's key clicks it (+${after.dlgClick - before.dlgClick}), the Make bar's Enter does not run (+${after.always - before.always})`)
  await page.evaluate(() => { document.getElementById('dlg').close(); document.activeElement?.blur() })

  // ── 4. With nothing focused, Enter is still the Make bar's and Space still jumps ──
  before = await log()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  after = await log()
  check(after.always === before.always + 1 && after.jump === before.jump + 1, `with no key focused Enter opens the Make bar (+${after.always - before.always}) and Space jumps (+${after.jump - before.jump})`)

  // ── 4b. A key that has the focus only because the mouse pressed it does not take Space from play ──
  await page.click('#key')
  before = await log()
  await page.keyboard.press('Space')
  after = await log()
  const focusLeft = await page.evaluate(() => document.activeElement?.id ?? '')
  check(after.jump === before.jump + 1 && after.keyClick === before.keyClick && focusLeft !== 'key', `a key clicked with the mouse, then Space: a jump (+${after.jump - before.jump}), no second press (+${after.keyClick - before.keyClick}), focus let go (${focusLeft || 'body'})`)

  // ── 5. A press ends in the mode that took it, though a solid mode came over it (#383: the laser kept burning) ──
  const use = await page.evaluate(() => { const r = document.getElementById('use').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })
  const holdRelease = async (between) => {
    await page.evaluate(() => window.__fight(true))
    const b = await log()
    await page.mouse.move(use.x, use.y)
    await page.mouse.down()
    await between()
    await page.mouse.up()
    await page.evaluate(() => { window.__solid(false); window.__fight(false) })
    const a = await log()
    return { down: a.down - b.down, up: a.up - b.up }
  }
  let r = await holdRelease(() => page.evaluate(() => window.__solid(true)))
  check(r.down === 1 && r.up === 1, `held, then the wheel opened over it: the release reaches the weapon (down ${r.down}, up ${r.up})`)
  r = await holdRelease(() => page.evaluate(() => window.__solid(true, true)))
  check(r.down === 1 && r.up === 1, `held, then the Make bar opened over it: the release reaches the weapon (down ${r.down}, up ${r.up})`)
  // The window left with the button down: the press ends then, and the late release does not end it twice.
  r = await holdRelease(() => page.evaluate(() => dispatchEvent(new Event('blur'))))
  check(r.down === 1 && r.up === 1, `held, then the window was left: the press ends once (down ${r.down}, up ${r.up})`)
  // A release with no press taken asks nobody.
  before = await log()
  await page.evaluate(() => { window.__fight(true); window.__controls.press(false); window.__fight(false) })
  after = await log()
  check(after.up === before.up, `a release with no press taken ends nothing (+${after.up - before.up})`)

  // ── 6. ⌘+letter: the letter is let go when Meta comes up (#383; a Mac sends no keyup for it) ──
  await page.evaluate(() => {
    dispatchEvent(new KeyboardEvent('keydown', { code: 'MetaLeft', key: 'Meta', metaKey: true }))
    dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w', metaKey: true }))
    dispatchEvent(new KeyboardEvent('keyup', { code: 'MetaLeft', key: 'Meta' }))
  })
  const wHeld = await held('KeyW')
  check(!wHeld, `W pressed with ⌘ is not held once ⌘ comes up (${wHeld})`)
  await page.evaluate(() => dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w' })))
  const wPlain = await held('KeyW')
  await page.evaluate(() => dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW', key: 'w' })))
  check(wPlain, `W alone is still held while down (${wPlain})`)

  // ── 7. A thumb on the move stick keeps steering when the stick changes side (#383) ──
  const cdp = await ctx.newCDPSession(page)
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 1 })) })
  await touch('touchStart', [[200, 500]])
  await touch('touchMove', [[230, 500]])
  await page.waitForTimeout(50)
  const was = await page.evaluate(() => [...window.__controls.stick])
  await page.evaluate(() => { window.__controls.stickSide = 'right' })
  await touch("touchMove", [[260, 500]])
  await page.waitForTimeout(50)
  const now = await page.evaluate(() => ({ stick: [...window.__controls.stick], thumb: window.__controls.thumb }))
  await touch('touchEnd', [])
  const after7 = await page.evaluate(() => ({ stick: [...window.__controls.stick], thumb: window.__controls.thumb }))
  await page.evaluate(() => { window.__controls.stickSide = 'left' })
  check(was[0] > 0.2 && now.thumb !== null && now.stick[0] > was[0], `the thumb that was down keeps steering after the side changed (stick x ${was[0].toFixed(2)} → ${now.stick[0].toFixed(2)})`)
  check(after7.thumb === null && after7.stick[0] === 0, `and lifting it lets the stick go (${after7.stick[0]})`)

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('input-stack: ok')
