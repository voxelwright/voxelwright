// The input stack under real events (#383): keys, pointer and touch go through page/input.ts in headless Chrome, with
// no GPU and no world. Each case is a fault the #359 sweep found, driven the way a player meets it:
//   - Enter or Space on a focused key presses that key, and neither opens the Make bar nor jumps nor stays held;
//   - a press a mode took ends in that mode, even when a solid mode (the wheel, the Make bar) came over it, or the
//     window was left, while it was held;
//   - a letter held with Meta (⌘ on a Mac, whose keyup the browser never sends) is let go when Meta comes up;
//   - a thumb down on the move stick keeps steering when the stick changes side under it.
//
//   node games/voxels-world/test/input-stack.mjs
import { loadPlaywright, serve } from '../../../engine/test/kit.mjs'
const { chromium } = await loadPlaywright()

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
<div data-play-key><button id="held" type="button">Held tool</button></div>
<dialog id="dlg"><button id="dlg-key" type="button">Close</button></dialog>
<script type="module">
  import { input } from '/page/input.ts'
  const canvas = document.getElementById('c')
  const controls = input(canvas, { useButton: document.getElementById('use') })
  const log = window.__log = { always: 0, keyClick: 0, dlgClick: 0, jump: 0, down: 0, up: 0, use: 0 }
  controls.push({ name: 'moving', key: (code) => { if (code === 'Space') { log.jump++; return true } return false }, use: () => { log.use++; return true } })
  controls.always('Enter', (e) => { log.always++; e.preventDefault(); return true })
  document.getElementById('key').addEventListener('click', () => { log.keyClick++ })
  log.heldClick = 0; document.getElementById('held').addEventListener('click', () => { log.heldClick++ })
  document.getElementById('dlg-key').addEventListener('click', () => { log.dlgClick++ })
  let leaveFight = null
  window.__fight = (on) => { leaveFight?.(); leaveFight = on ? controls.push({ name: 'fighting', pointerDown: () => { log.down++; return true }, pointerUp: () => { log.up++; return true } }) : null }
  let leaveSolid = null
  window.__solid = (on, text = false) => { leaveSolid?.(); leaveSolid = on ? controls.push({ name: 'choosing', solid: true, text, every: true, key: () => true }) : null }
  window.__controls = controls
  window.__ready = true
</script></body></html>`

const PAD_HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><style>html, body { margin: 0; height: 100%; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; }</style></head>
<body>
<button id="explore" type="button">EXPLORE</button><button id="other" type="button">Other</button>
<canvas id="c"></canvas>
<dialog id="dlg"><p>Drive controls</p><button id="dlg-key" type="button">Done</button></dialog>
<div id="menu" hidden><button id="menu-key" type="button">Fog</button></div>
<input id="line" type="text">
<script type="module">
  // A standard pad the page reads as the browser would give it.
  const pad = window.__pad = { index: 0, id: 'harness pad', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }
  Object.defineProperty(navigator, 'getGamepads', { value: () => [pad], configurable: true })
  import('/page/input.ts').then(({ input }) => {
    const controls = input(document.getElementById('c'))
    const ev = new Event('gamepadconnected'); Object.defineProperty(ev, 'gamepad', { value: pad }); dispatchEvent(ev)
    const log = window.__log = { explore: 0, other: 0, jump: 0, menu: 0, dlgKey: 0, menuEscape: 0, lineEscape: 0, wheel: [] }
    controls.push({ name: 'moving', key: (code) => { if (code === 'Space') { log.jump++; return true } return false } })
    controls.always('PadMenu', () => { log.menu++; return true })
    document.getElementById('explore').addEventListener('click', () => { log.explore++ })
    document.getElementById('other').addEventListener('click', () => { log.other++ })
    document.getElementById('dlg-key').addEventListener('click', () => { log.dlgKey++ })
    document.getElementById('menu').addEventListener('keydown', (e) => { if (e.key === 'Escape') log.menuEscape++ })
    document.getElementById('line').addEventListener('keydown', (e) => { if (e.key === 'Escape') log.lineEscape++ })
    let leaveStill = null, leaveWheel = null, leaveTyping = null
    window.__still = (on) => { leaveStill?.(); leaveStill = on ? controls.push({ name: 'first', still: true }) : null }
    window.__wheel = (on) => { leaveWheel?.(); leaveWheel = on ? controls.push({ name: 'choosing', solid: true, every: true, key: (code) => { log.wheel.push(code); return true } }) : null }
    window.__typing = (on) => { leaveTyping?.(); leaveTyping = on ? controls.push({ name: 'typing', solid: true, text: true }) : null; if (on) document.getElementById('line').focus() }
    window.__controls = controls
    window.__ready = true
  })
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

  await page.evaluate(() => {
    const pop = window.__controls.push({ name: 'tuner', solid: true, cancel: () => pop() })
    window.dispatchEvent(new Event('blur'))
  })
  check(await page.evaluate(() => window.__controls.top === 'moving') && !errors.length, 'a tuner can remove itself during cancellation')

  // A single Escape closes the dare. The ordinary Settings handler sees
  // only an unclaimed Escape, including when the browser unlocks the mouse.
  await page.evaluate(async () => {
    const { roamHud } = await import('/games/voxels-world/places/sf/free-roam-ui.ts')
    const { SPOTS } = await import('/games/voxels-world/places/sf/free-roam-spots.ts')
    const controls = window.__controls, panel = document.body.appendChild(document.createElement('div'))
    const leave = controls.push({ name: 'mounted', solid: true })
    const hud = roamHud({ panel: () => panel }, controls, () => {}, () => hud.hide())
    const offer = () => hud.show({ spot: SPOTS[0], phase: 'offer' }, 0, false)
    const log = window.__log
    log.settings = 0
    const opened = e => { if (e.code === 'Escape' && !e.defaultPrevented) log.settings++ }
    addEventListener('keydown', opened)
    const off = controls.onPointerEscape(() => { log.settings++ })
    window.__unlock = () => {
      offer()
      Object.defineProperty(document, 'pointerLockElement', { value: document.getElementById('c'), configurable: true })
      document.dispatchEvent(new Event('pointerlockchange'))
      delete document.pointerLockElement
      document.dispatchEvent(new Event('pointerlockchange'))
    }
    window.__endDare = () => { hud.hide(); off(); removeEventListener('keydown', opened); leave(); panel.remove() }
    offer()
  })
  await page.keyboard.press('Escape')
  check((await log()).settings === 0 && await page.evaluate(() => window.__controls.top === 'mounted'), 'Escape dismisses just the street dare')
  await page.keyboard.press('Escape')
  check((await log()).settings === 1, 'the next unclaimed Escape opens Settings')
  await page.waitForTimeout(70)
  await page.evaluate(() => window.__unlock())
  await page.waitForTimeout(40)
  check((await log()).settings === 1 && await page.evaluate(() => window.__controls.top === 'mounted'), 'unlock cancels the dare without opening Settings')
  await page.evaluate(() => window.__endDare())

  // Walking past a pickup or vehicle changes the available action mid-stride.
  for (const shift of ['ShiftLeft', 'ShiftRight']) {
    await page.keyboard.down('KeyW')
    await page.keyboard.down(shift)
    await page.evaluate(() => { window.__leavePrompt = window.__controls.push({ name: 'take', keepHeld: true }) })
    check(await held('KeyW') && await held(shift), `entering prompt range keeps W and ${shift} held`)
    await page.evaluate(() => window.__leavePrompt())
    check(await held('KeyW') && await held(shift), `leaving prompt range keeps W and ${shift} held`)
    await page.keyboard.up(shift)
    check(await held('KeyW') && !(await held(shift)), `releasing ${shift} returns to walking`)
    await page.keyboard.up('KeyW')
  }

  // ── 0. Tab under a mode that takes every key (an instrument, a recovery) moves nothing; in a dialog it is the browser's (#3322) ──
  {
    const focus = () => page.evaluate(() => (document.activeElement === document.body ? '' : document.activeElement?.id))
    await page.evaluate(() => window.__solid(true))
    for (const key of ['Tab', 'Shift+Tab']) { await page.keyboard.press(key); check(await focus() === '', `${key} taken by a mode leaves the focus alone (${await focus()})`) }
    await page.evaluate(() => { const d = document.getElementById('dlg'); const b = document.createElement('button'); b.id = 'dlg-more'; d.append(b); d.showModal() })
    const first = await focus()
    await page.keyboard.press('Tab')
    const next = await focus()
    await page.keyboard.press('Shift+Tab')
    check(first === 'dlg-key' && next === 'dlg-more' && await focus() === 'dlg-key', `under a dialog Tab goes on and Shift+Tab back (${first} → ${next} → ${await focus()})`)
    await page.evaluate(() => { document.getElementById('dlg').close(); document.getElementById('dlg-more').remove(); document.activeElement?.blur(); window.__solid(false) })
    // (The first may go round from the end of the page.)
    for (let i = 0; i < 2 && !(await focus()); i++) await page.keyboard.press('Tab')
    check(await focus() !== '', `a Tab no mode takes moves the focus as ever (${await focus()})`)
    await page.evaluate(() => document.activeElement?.blur())
  }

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

  // ── 4a. A key of play (data-play-key: the held tool's key) leaves Space to the world, and Enter still presses it (#13) ──
  await page.focus('#held')
  before = await log()
  await page.keyboard.press('Space')
  after = await log()
  check(after.jump === before.jump + 1 && after.heldClick === before.heldClick, `Space on a focused key of play jumps (+${after.jump - before.jump}) and does not press it (+${after.heldClick - before.heldClick})`)
  await page.focus('#held')
  before = await log()
  await page.keyboard.press('Enter')
  after = await log()
  check(after.heldClick === before.heldClick + 1 && after.always === before.always, `Enter on a focused key of play presses it (+${after.heldClick - before.heldClick}), not the Make bar (+${after.always - before.always})`)
  await page.evaluate(() => document.activeElement?.blur())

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

  // ── 7b. #1490: controls.has() detects menu modes even when a solid sub-mode is stacked over them ──
  const stackHas = await page.evaluate(() => {
    const c = window.__controls
    const popMenu = c.push({ name: 'settings', solid: true, text: true, still: true })
    const popSub = c.push({ name: 'sub-modal', solid: true, text: true })
    const res = { top: c.top, liveSettings: c.live('settings'), hasSettings: c.has('settings'), hasMissing: c.has('lobbies') }
    popSub()
    popMenu()
    return { ...res, afterPop: c.has('settings') }
  })
  check(stackHas.top === 'sub-modal' && !stackHas.liveSettings && stackHas.hasSettings && !stackHas.hasMissing && !stackHas.afterPop,
    `#1490 controls.has() finds menu modes under a solid sub-mode (${JSON.stringify(stackHas)})`)

  // ── 7c. #1490: pointerlockerror recovers cleanly and enables drag-look fallback without throwing ──
  const lockRecovery = await page.evaluate(() => {
    const c = window.__controls
    const canvas = document.getElementById('c')
    const origReq = canvas.requestPointerLock
    canvas.requestPointerLock = () => Promise.reject(new DOMException('User exited lock', 'SecurityError'))
    canvas.click()
    document.dispatchEvent(new Event('pointerlockerror'))
    // Drag on canvas should now turn the camera instead of leaving mouse-look dead
    canvas.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 200, clientY: 200, bubbles: true }))
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 240, clientY: 200, bubbles: true }))
    window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX: 240, clientY: 200, bubbles: true }))
    const [dx] = c.turn()
    canvas.requestPointerLock = origReq
    return { dx }
  })
  check(lockRecovery.dx > 0, `#1490 pointerlockerror recovers with drag-look fallback (dx=${lockRecovery.dx.toFixed(4)})`)

  // ── 7d. Holding Ctrl in active gameplay blocks browser hotkeys, beforeunload (Ctrl+W), and canvas contextmenu ──
  const ctrlChecks = await page.evaluate(async () => {
    const { getActiveAppHsm } = await import('/runtime/app-hsm.ts')
    const hsm = getActiveAppHsm()
    const c = window.__controls
    const canvas = document.getElementById('c')
    const fireKey = (code, opts = {}, target = window) => {
      const ev = new KeyboardEvent('keydown', { code, bubbles: true, cancelable: true, ...opts })
      target.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const fireUp = (code, target = window) => {
      target.dispatchEvent(new KeyboardEvent('keyup', { code, bubbles: true }))
    }
    const fireBeforeUnload = () => {
      const ev = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const fireContextMenu = () => {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      canvas.dispatchEvent(ev)
      return ev.defaultPrevented
    }

    // Active play: Ctrl + movement/action/tab/browser-hotkey keys are prevented while still updating held state.
    fireKey('ControlLeft', { ctrlKey: true })
    const blockedCodes = ['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyR', 'KeyF', 'KeyP', 'KeyT', 'KeyN', 'KeyC', 'Tab', 'Digit1', 'F4']
    const blocked = blockedCodes.every((code) => fireKey(code, { ctrlKey: true }) && c.held(code))
    const shiftBlocked = fireKey('KeyW', { ctrlKey: true, shiftKey: true }) && fireKey('KeyC', { ctrlKey: true, shiftKey: true })
    for (const code of blockedCodes) fireUp(code)

    // Preserved shortcuts during active play: browser zoom, DevTools (Ctrl+Shift+I), F5/F11/F12, Escape, plain keys.
    const preserved =
      !fireKey('Equal', { ctrlKey: true }) &&
      !fireKey('Minus', { ctrlKey: true }) &&
      !fireKey('Digit0', { ctrlKey: true }) &&
      !fireKey('KeyI', { ctrlKey: true, shiftKey: true }) &&
      !fireKey('F12', { ctrlKey: true }) &&
      !fireKey('F5', { ctrlKey: true }) &&
      !fireKey('Escape', { ctrlKey: true }) &&
      !fireKey('KeyS', { ctrlKey: false })

    // Reading the selected words lays the page out: an ordinary key never does it (#2590).
    const readWords = Selection.prototype.toString
    let wordsRead = 0
    Selection.prototype.toString = function () { wordsRead++; return readWords.call(this) }
    for (const code of ['KeyW', 'Space', 'KeyF']) fireKey(code, { ctrlKey: false })
    fireKey('KeyS', { ctrlKey: true })
    const keysReadNoWords = wordsRead === 0
    Selection.prototype.toString = readWords

    // Highlighted text keeps Ctrl+C working.
    const span = document.body.appendChild(document.createElement('span'))
    span.textContent = 'copyable chat'
    const range = document.createRange()
    range.selectNodeContents(span)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    const copyAllowed = !fireKey('KeyC', { ctrlKey: true })
    sel.removeAllRanges()
    span.remove()

    // beforeunload while holding Ctrl in active play is blocked (Ctrl+W tab-close safety net) and clears held Ctrl.
    const unloadBlockedWithCtrl = fireBeforeUnload()
    const ctrlClearedAfterUnload = !c.held('ControlLeft')
    // Without Ctrl held, beforeunload is NOT blocked (normal tab close / navigation / F5 stays unimpeded).
    const unloadFreeWithoutCtrl = !fireBeforeUnload()

    // Non-play states (text mode, still view, modal, open dialog, text input) never block Ctrl hotkeys or beforeunload.
    const popText = c.push({ name: 'typing', solid: true, text: true })
    fireKey('ControlLeft', { ctrlKey: true })
    const textUnblocked = !fireKey('KeyS', { ctrlKey: true }) && !fireBeforeUnload()
    fireUp('ControlLeft')
    popText()

    const popStill = c.push({ name: 'landing', solid: true, still: true })
    fireKey('ControlLeft', { ctrlKey: true })
    const stillUnblocked = !fireKey('KeyS', { ctrlKey: true }) && !fireBeforeUnload()
    fireUp('ControlLeft')
    popStill()

    const popModal = hsm.pushModal({ id: 'test-modal', kind: 'settings', priority: 10, pausesSim: true, releasesPointerLock: false, blocksSettingsEscape: true })
    fireKey('ControlLeft', { ctrlKey: true })
    const modalUnblocked = !fireKey('KeyS', { ctrlKey: true }) && !fireBeforeUnload()
    fireUp('ControlLeft')
    popModal()

    const inp = document.body.appendChild(document.createElement('input'))
    inp.focus()
    const inputUnblocked = !fireKey('KeyA', { ctrlKey: true }, inp) && !fireKey('KeyS', { ctrlKey: true }, inp)
    inp.remove()

    // Canvas contextmenu (macOS Ctrl+Click / right-click) is blocked in active play, allowed in still/modal views.
    const ctxBlockedInPlay = fireContextMenu()
    const popStill2 = c.push({ name: 'landing', solid: true, still: true })
    const ctxAllowedInStill = !fireContextMenu()
    popStill2()

    fireUp('ControlLeft')
    return {
      blocked, shiftBlocked, preserved, copyAllowed, keysReadNoWords,
      unloadBlockedWithCtrl, ctrlClearedAfterUnload, unloadFreeWithoutCtrl,
      textUnblocked, stillUnblocked, modalUnblocked, inputUnblocked,
      ctxBlockedInPlay, ctxAllowedInStill,
    }
  })
  check(ctrlChecks.blocked && ctrlChecks.shiftBlocked, `holding Ctrl in active play blocks browser hotkeys while keeping movement keys held (${JSON.stringify(ctrlChecks)})`)
  check(ctrlChecks.keysReadNoWords, 'a key of play does not have the page laid out to read selected words')
  check(ctrlChecks.preserved && ctrlChecks.copyAllowed, 'browser zoom, DevTools (Ctrl+Shift+I), F5/F12, Escape, and Ctrl+C on selected text stay allowed')
  check(ctrlChecks.unloadBlockedWithCtrl && ctrlChecks.ctrlClearedAfterUnload && ctrlChecks.unloadFreeWithoutCtrl, 'beforeunload guards Ctrl+W while Ctrl is held in play, clears Ctrl after prompt, and never blocks normal closes')
  check(ctrlChecks.textUnblocked && ctrlChecks.stillUnblocked && ctrlChecks.modalUnblocked && ctrlChecks.inputUnblocked, 'Ctrl hotkeys and beforeunload stay unblocked in text modes, inputs, modals, and still views')
  check(ctrlChecks.ctxBlockedInPlay && ctrlChecks.ctxAllowedInStill, 'canvas contextmenu is blocked during active play and allowed on still views')

  // ── 8. A pad alone (#382): menus by the d-pad, A and B; Menu asks for Settings; the wheel by the d-pad ──
  const pad = await ctx.newPage()
  pad.on('pageerror', (e) => errors.push(String(e)))
  await pad.route('**/__pad-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: PAD_HARNESS }))
  await pad.goto(`${server.url}/__pad-harness__`)
  await pad.waitForFunction(() => window.__ready === true)
  const plog = () => pad.evaluate(() => ({ ...window.__log, focus: document.activeElement?.id ?? '', device: window.__controls.device, data: document.documentElement.dataset.input }))
  /** Presses a pad button for one poll and lets it go on the next (standard mapping index). */
  const tap = (i) => pad.evaluate((b) => { window.__pad.buttons[b] = { pressed: true, value: 1 }; window.__controls.poll(0.016); window.__pad.buttons[b] = { pressed: false, value: 0 }; window.__controls.poll(0.016) }, i)
  const A = 0, B = 1, MENU = 9, UP = 12, DOWN = 13

  // The still first view: the pad's A finds the first key, the d-pad goes on to the next, A presses it.
  await pad.evaluate(() => window.__still(true))
  await tap(A)
  let p = await plog()
  check(p.focus === 'explore' && p.device === 'pad' && p.data === 'pad', `a still view: the pad's A puts the focus on its first key (${p.focus || 'none'}), and the pad is the device used last (${p.device}, html ${p.data})`)
  await tap(DOWN)
  await tap(A)
  p = await plog()
  check(p.focus === 'other' && p.other === 1 && p.explore === 0 && !(await pad.evaluate(() => window.__controls.held('Space'))), `the d-pad moves to the next key (${p.focus}) and A presses it (other ${p.other}, explore ${p.explore}), holding no jump`)
  await tap(UP)
  await tap(A)
  p = await plog()
  check(p.explore === 1 && p.jump === 0, `up and A press the first key: the first view is left by a pad alone (explore ${p.explore}, jumps ${p.jump})`)
  await pad.evaluate(() => { window.__still(false); document.activeElement?.blur() })

  // In play nothing is up: A jumps, B is play's, Menu asks for the menu.
  await tap(A)
  await tap(MENU)
  p = await plog()
  check(p.jump === 1 && p.menu === 1, `in play the pad's A still jumps (${p.jump}) and Menu asks for the page's menu (${p.menu})`)

  const darePad = await pad.evaluate(async () => {
    const { roamHud } = await import('/games/voxels-world/places/sf/free-roam-ui.ts')
    const { SPOTS } = await import('/games/voxels-world/places/sf/free-roam-spots.ts')
    const controls = window.__controls, panel = document.body.appendChild(document.createElement('div'))
    const keys = []
    const pop = controls.push({ name: 'mounted', solid: true, key(code) { keys.push(code); return true } })
    let retries = 0
    const hud = roamHud({ panel: () => panel }, controls, () => retries++, () => {})
    const down = (button, held) => {
      window.__pad.buttons[button] = { pressed: held, value: Number(held) }
      controls.poll(0.016)
    }
    const spot = SPOTS[0]
    hud.show({ spot, phase: 'offer' }, 0, false)
    const hint = panel.querySelector('button').textContent
    down(13, true); down(13, true); down(13, false)
    hud.show({ spot, phase: 'ready' }, 0, false)
    const closeTuner = controls.push({ name: 'radio-tuner', keepHeld: true })
    down(13, true); down(13, false)
    closeTuner()
    const closeModal = controls.push({ name: 'dialog', solid: true, every: true, key() { return true } })
    down(13, true); down(13, false)
    closeModal()
    down(5, true); down(5, false) // RB still cycles chase cameras.
    down(3, true); down(3, false) // Y still exits the vehicle.
    hud.hide()
    down(13, true); down(13, false)
    pop()
    controls.poll(0.016) // observe dismount with both triggers released
    panel.remove()
    return { retries, hint, keys }
  })
  check(darePad.retries === 2 && /D-pad down/i.test(darePad.hint) && darePad.keys.join() === 'KeyC,KeyF,KeyC',
    'D-pad down retries through a non-solid tuner but stops at a modal, preserving camera and exit controls')

  const recoveryAxes = await pad.evaluate(() => {
    const controls = window.__controls, gamepad = window.__pad
    gamepad.buttons[7] = { pressed: true, value: 1 }
    gamepad.axes[0] = 0.8
    controls.poll(0.016)
    const before = controls.driveAxes?.go
    const pop = controls.push({ name: 'recovery', solid: true, neutralMovement: true })
    controls.poll(0.016)
    const covered = { drive: controls.driveAxes, stick: [...controls.stick] }
    pop()
    controls.poll(0.016)
    const after = controls.driveAxes?.go
    gamepad.buttons[7] = { pressed: false, value: 0 }
    gamepad.axes[0] = 0
    controls.poll(0.016)
    return { before, covered, after }
  })
  check(recoveryAxes.before > 0.9 && recoveryAxes.covered.drive === null &&
    recoveryAxes.covered.stick.every((axis) => axis === 0) && recoveryAxes.after > 0.9,
    'recovery neutralizes analog movement while covered and restores it afterward')

  // An open dialog: d-pad and A press its keys, B puts it away.
  await pad.evaluate(() => document.getElementById('dlg').showModal())
  await tap(DOWN)
  await tap(A)
  p = await plog()
  check(p.dlgKey === 1 && p.jump === 1, `an open dialog: the d-pad finds its key and A presses it (${p.dlgKey}), no jump (${p.jump})`)
  await tap(B)
  const dlgOpen = await pad.evaluate(() => document.getElementById('dlg').open)
  check(!dlgOpen, `B puts the dialog away (open ${dlgOpen})`)

  // A panel marked as a pad's menu (Settings opened by Menu): B is Escape to it.
  await pad.evaluate(() => { const m = document.getElementById('menu'); m.hidden = false; m.dataset.padMenu = ''; document.getElementById('menu-key').focus() })
  await tap(B)
  p = await plog()
  check(p.menuEscape === 1 && p.jump === 1, `B in a pad's menu panel is its Escape (${p.menuEscape})`)
  await pad.evaluate(() => { const m = document.getElementById('menu'); m.hidden = true; delete m.dataset.padMenu; document.activeElement?.blur() })

  // The tool wheel (solid, every key its own): the d-pad steps it, A picks, and neither moves the body.
  await pad.evaluate(() => window.__wheel(true))
  await tap(DOWN)
  await tap(UP)
  await tap(A)
  p = await plog()
  check(p.wheel.join(' ') === 'ArrowDown ArrowUp Enter' && p.jump === 1, `the wheel hears the d-pad as arrows and A as Enter (${p.wheel.join(' ')})`)
  await pad.evaluate(() => window.__wheel(false))

  // The Make bar (a text mode): B is Escape to the line.
  await pad.evaluate(() => window.__typing(true))
  await tap(B)
  p = await plog()
  check(p.lineEscape === 1, `B with the Make bar open is Escape to its line (${p.lineEscape})`)
  await pad.evaluate(() => window.__typing(false))

  // A key on the keyboard makes the keyboard the device used last again.
  await pad.keyboard.press('KeyZ')
  p = await plog()
  check(p.device === 'keys' && p.data === 'keys', `a key pressed: the keyboard is the device used last (${p.device})`)

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('input-stack: ok')
