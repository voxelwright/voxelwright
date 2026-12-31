// Multi-touch HUD & gameplay controls regression check:
// Verifies in real headless Chromium (390x844 mobile touch viewport with CDP multi-touch events) that tapping or holding
// any control while still holding the left-thumb running stick on `<canvas>` registers reliably without dropping the
// stick or double-firing on single-touch/programmatic clicks.
//
//   node test/touch-multitouch.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const server = await serve()
const browser = await chromium.launch({ headless: true })

try {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  const page = await ctx.newPage()
  const cdp = await ctx.newCDPSession(page)
  const errors = []
  page.on('pageerror', (e) => { console.error('PAGEERROR:', e); errors.push(String(e)) })

  await page.route('**/__touch-harness__*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; touch-action: none; user-select: none; -webkit-user-select: none; }
  canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; display: block; touch-action: none; z-index: 0; }
  #extra-hud { position: fixed; inset: 0; pointer-events: none; z-index: 10; }
  #extra-hud > * { pointer-events: auto; position: fixed; }
  #cue-drive { left: 140px; top: 320px; padding: 10px 16px; background: #222; color: #fff; }
  #phone-btn { right: 70px; top: 14px; width: 44px; height: 44px; }
  #minimap { left: 14px; top: 14px; width: 88px; height: 88px; background: #18202c; color: #fff; }
  #social-greet { left: 140px; top: 400px; height: 44px; padding: 0 14px; }
  #radio-toast { left: 14px; top: 120px; width: 140px; height: 44px; background: #1c2432; color: #fff; }
  #radio-label { left: 14px; top: 180px; padding: 10px 14px; background: #222; color: #fff; }
</style>
</head>
<body>
<canvas id="c"></canvas>
<div id="extra-hud">
  <p id="cue-drive" class="tap">Drive</p>
  <button id="phone-btn" type="button">Phone</button>
  <div id="minimap" role="button" tabindex="0">Map</div>
  <button id="social-greet" type="button" class="vw-social-btn">Greet</button>
  <div id="radio-toast" data-panel="radio-toast">Radio</div>
  <label id="radio-label"><input id="radio-input" type="radio" name="grp" value="fog">Fog</label>
</div>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import { playHud } from '/page/play-hud.ts'

  const canvas = document.getElementById('c')
  const controls = input(canvas, { phone: true })
  const log = window.__log = {
    use: 0,
    pressDown: 0,
    pressUp: 0,
    walks: 0,
    jumpKey: 0,
    cue: 0,
    phone: 0,
    minimap: 0,
    social: 0,
    radioToast: 0,
    radioChange: 0,
    canvasClicks: 0,
    tool: 0,
    weaponMode: false,
    walking: true,
  }
  canvas.addEventListener('click', () => { log.canvasClicks++ })

  let leaveWeapon = null
  const setWeapon = (on) => {
    log.weaponMode = on
    leaveWeapon?.()
    leaveWeapon = null
    if (on) {
      leaveWeapon = controls.push({
        name: 'fighting',
        pointerDown: () => { log.pressDown++; return true },
        pointerUp: () => { log.pressUp++; return true },
        use: () => { log.use++; return true },
      })
    }
  }
  window.__setWeapon = setWeapon

  controls.push({
    name: 'moving',
    use: () => { log.use++; return true },
    key: (code) => { if (code === 'Space') { log.jumpKey++; return true } return false },
  })

  const watchers = new Set()
  const march = { sun: { angle: 0 }, day: 1, rain: 0, fog: 0, cloud: 0, sky: null }
  const tools = ['Hammer', 'Charge', 'Rifle', 'Laser']
  let hour = 12
  const ui = realmControls({
    march,
    controls,
    hour: () => hour,
    setHour: (h) => { hour = h },
    east: () => 0,
    tools,
    tool: () => log.tool,
    pickTool: (i) => { log.tool = i },
    reset: () => {},
    watch: (fn) => watchers.add(fn),
  })
  // Mimic entry.ts / explore.ts .walks + .up wiring
  const up = ui.root.querySelector('.act .up')
  const walks = Object.assign(document.createElement('button'), { className: 'vx-button walks', type: 'button', textContent: 'Fly' })
  let walksSkipClickUntil = 0
  walks.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return
    e.preventDefault()
    e.stopPropagation()
    walksSkipClickUntil = performance.now() + 450
    log.walking = !log.walking
    log.walks++
  })
  walks.addEventListener('click', (e) => {
    if (performance.now() < walksSkipClickUntil) { walksSkipClickUntil = 0; e.preventDefault(); return }
    log.walking = !log.walking
    log.walks++
  })
  up.before(walks)
  up.addEventListener('pointerdown', () => {
    if (log.walking) dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }))
  })

  const me = {
    get on() { return log.walking },
    walk(v) { log.walking = v },
    aloft: false,
    canopy: false,
    jet: { on: false, stalled: 0 },
    lift: 'free',
    feet: { at: [0, 0, 0], yaw: 0, speed: 0 },
    figure: { at: [0, 0, 0], yaw: 0, seed: 1, own: true },
  }
  const hud = playHud({
    ui,
    me,
    input: controls,
    project: () => null,
    fine: 1,
    tools,
    tool: () => log.tool,
    pickTool: (i) => { log.tool = i },
    watch: (fn) => watchers.add(fn),
    engaged: () => true,
  })
  for (const fn of watchers) fn(16)

  // Extra click-driven HUD controls (cue, phone, minimap, social, radio toast, radio label)
  document.getElementById('cue-drive').addEventListener('click', () => { log.cue++ })
  document.getElementById('phone-btn').addEventListener('click', () => { log.phone++ })
  const mm = document.getElementById('minimap')
  mm.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  mm.addEventListener('click', () => { log.minimap++ })
  document.getElementById('social-greet').addEventListener('click', () => { log.social++ })
  const rt = document.getElementById('radio-toast')
  rt.addEventListener('pointerdown', (e) => { e.stopPropagation() })
  rt.addEventListener('click', () => { log.radioToast++ })
  document.getElementById('radio-input').addEventListener('change', () => { log.radioChange++ })

  window.__controls = controls
  window.__ui = ui
  window.__hud = hud
  window.__watchers = watchers
  window.__ready = true
</script>
</body>
</html>`,
    })
  })

  await page.goto(`${server.url}/__touch-harness__?kit=plain`)
  await page.waitForFunction(() => window.__ready === true)

  const centerOf = (selector) => page.evaluate((sel) => {
    const el = document.querySelector(sel)
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height }
  }, selector)

  const getState = () => page.evaluate(() => ({
    log: { ...window.__log },
    stick: [...window.__controls.stick],
    thumb: window.__controls.thumb,
    settingsOpen: window.__ui.settingsOpen,
    choosing: window.__hud.choosing,
    radioChecked: document.getElementById('radio-input').checked,
  }))

  // ── 1. Start running with left thumb (Finger 10) on left half of canvas ──
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 75, y: 680, id: 10 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 75, y: 600, id: 10 }] })
  let st = await getState()
  check(st.stick[1] < -0.8, `left thumb is actively running forward (stick=${st.stick.map((n) => n.toFixed(2)).join(',')})`)

  // ── 2. While running, tap .use (one-shot tool: Hammer/Charge) ──
  const usePt = await centerOf('#realm .act .use')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: usePt.x, y: usePt.y, id: 11 }] })
  st = await getState()
  check(st.log.use === 1, `tapping .use while running fires immediately on pointerdown (use=${st.log.use})`)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: usePt.x, y: usePt.y, id: 11 }] })
  await page.waitForTimeout(30)
  st = await getState()
  check(st.log.use === 1 && st.stick[1] < -0.8, `releasing .use while running does not double-fire and keeps running stick live (use=${st.log.use}, stickY=${st.stick[1].toFixed(2)})`)

  // ── 3. While running, rapid 3x tap on .use (shooting mode: Rifle/Rocket) ──
  await page.evaluate(() => window.__setWeapon(true))
  for (let i = 0; i < 3; i++) {
    const id = 20 + i
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: usePt.x, y: usePt.y, id }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: usePt.x, y: usePt.y, id }] })
  }
  await page.waitForTimeout(30)
  st = await getState()
  check(st.log.pressDown === 3 && st.log.pressUp === 3 && st.log.use === 1, `3 rapid shooting taps while running register 3 pressDown + 3 pressUp with 0 stray use() (down=${st.log.pressDown}, up=${st.log.pressUp}, use=${st.log.use})`)

  // ── 4. While running, hold .use (Laser / Cleave hold-to-fire) ──
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: usePt.x, y: usePt.y, id: 25 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 85, y: 590, id: 10 }] })
  st = await getState()
  check(st.log.pressDown === 4 && st.log.pressUp === 3, `holding .use while running keeps weapon active until lift (down=${st.log.pressDown}, up=${st.log.pressUp})`)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: usePt.x, y: usePt.y, id: 25 }] })
  st = await getState()
  check(st.log.pressUp === 4, `lifting held .use ends weapon press cleanly (up=${st.log.pressUp})`)
  await page.evaluate(() => window.__setWeapon(false))

  // ── 5. While running, tap .up (Jump); .walks (Fly) is hidden on foot per #1333 ──
  const upPt = await centerOf('#realm .act .up')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: upPt.x, y: upPt.y, id: 30 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: upPt.x, y: upPt.y, id: 30 }] })
  await page.waitForTimeout(30)
  const walksHidden = await page.evaluate(() => !document.querySelector('#realm .act .walks')?.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
  st = await getState()
  check(st.log.jumpKey === 1 && walksHidden && st.stick[1] < -0.8, `tapping Jump while running registers jump, hides Fly on foot, and preserves run stick (jump=${st.log.jumpKey}, walksHidden=${walksHidden})`)

  // ── 6. While running, open radial tool wheel via .toolkey and tap a wedge ──
  const toolKeyPt = await centerOf('#realm .act .toolkey')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: toolKeyPt.x, y: toolKeyPt.y, id: 32 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: toolKeyPt.x, y: toolKeyPt.y, id: 32 }] })
  st = await getState()
  check(st.choosing === true, `tapping .toolkey while running opens radial wheel (choosing=${st.choosing})`)
  const wedgePt = await page.evaluate(() => {
    const r = document.querySelector('#realm .radial .pie').getBoundingClientRect()
    // Tool 2 (index 2 of 4 -> bottom wedge)
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.8) }
  })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: wedgePt.x, y: wedgePt.y, id: 33 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: wedgePt.x, y: wedgePt.y, id: 33 }] })
  await page.waitForTimeout(30)
  st = await getState()
  check(st.choosing === false && st.log.tool !== 0 && st.stick[1] < -0.8, `tapping a radial wheel wedge while running selects tool ${st.log.tool} and closes wheel without dropping stick`)

  // ── 7. While running, tap every click-driven HUD control (bridge test: cue, phone, minimap, social, radio toast, radio label, settings gear) ──
  const tapWhileRunning = async (selector, id) => {
    const pt = await centerOf(selector)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y, id }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: pt.x, y: pt.y, id }] })
  }
  await tapWhileRunning('#cue-drive', 40)
  await tapWhileRunning('#phone-btn', 41)
  await tapWhileRunning('#minimap', 42)
  await tapWhileRunning('#social-greet', 43)
  await tapWhileRunning('#radio-toast', 44)
  await tapWhileRunning('#radio-label', 45)
  await tapWhileRunning('#realm .fold', 46)
  await page.waitForTimeout(30)
  st = await getState()
  check(st.log.cue === 1, `world cue tap registers while running (cue=${st.log.cue})`)
  check(st.log.phone === 1, `phone button tap registers while running (phone=${st.log.phone})`)
  check(st.log.minimap === 1, `minimap tap (with stopPropagation on pointerdown) registers while running (minimap=${st.log.minimap})`)
  check(st.log.social === 1, `social button tap registers while running (social=${st.log.social})`)
  check(st.log.radioToast === 1, `radio toast tap (with stopPropagation on pointerdown) registers while running (radioToast=${st.log.radioToast})`)
  check(st.log.radioChange === 1 && st.radioChecked === true, `radio <label> tap registers & fires change while running (change=${st.log.radioChange}, checked=${st.radioChecked})`)
  check(st.settingsOpen === true, `settings gear tap opens settings while running (open=${st.settingsOpen})`)
  // Close settings again while still running
  await tapWhileRunning('#realm .fold', 47)
  await page.waitForTimeout(30)
  st = await getState()
  check(st.settingsOpen === false, `settings gear tap closes settings while running (open=${st.settingsOpen})`)

  // ── 8. While running, dragging off a button or touching canvas must NOT trigger synthetic click ──
  const phonePt = await centerOf('#phone-btn')
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: phonePt.x, y: phonePt.y, id: 50 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: phonePt.x - 60, y: phonePt.y + 60, id: 50 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: phonePt.x - 60, y: phonePt.y + 60, id: 50 }] })
  // Right-half canvas tap while running (camera look)
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 300, y: 300, id: 51 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: 300, y: 300, id: 51 }] })
  await page.waitForTimeout(30)
  st = await getState()
  check(st.log.phone === 1 && st.log.canvasClicks === 0, `dragging off button or tapping canvas while running synthesizes no click (phone=${st.log.phone}, canvasClicks=${st.log.canvasClicks})`)

  // Release left thumb
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: 85, y: 590, id: 10 }] })

  // ── 9. Reverse overlap order: Finger 0 down on button FIRST, Finger 1 touches canvas BEFORE Finger 0 lifts ──
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: phonePt.x, y: phonePt.y, id: 60 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 75, y: 680, id: 61 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: phonePt.x, y: phonePt.y, id: 60 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: 75, y: 680, id: 61 }] })
  await page.waitForTimeout(30)
  st = await getState()
  check(st.log.phone === 2, `reverse overlap (button down -> canvas down -> button up) still registers tap (phone=${st.log.phone})`)

  // ── 10. Single-touch taps fire ONCE (zero double-firing) ──
  const beforeSingle = (await getState()).log
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: usePt.x, y: usePt.y, id: 70 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: usePt.x, y: usePt.y, id: 70 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: upPt.x, y: upPt.y, id: 71 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: upPt.x, y: upPt.y, id: 71 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: phonePt.x, y: phonePt.y, id: 72 }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: phonePt.x, y: phonePt.y, id: 72 }] })
  await page.waitForTimeout(40)
  st = await getState()
  check(
    st.log.use === beforeSingle.use + 1 && st.log.jumpKey === beforeSingle.jumpKey + 1 && st.log.phone === beforeSingle.phone + 1,
    `single-touch taps fire once each without double-firing (use +${st.log.use - beforeSingle.use}, jump +${st.log.jumpKey - beforeSingle.jumpKey}, phone +${st.log.phone - beforeSingle.phone})`,
  )

  // ── 11. Programmatic .click() still fires once (keyboard / accessibility / test compatibility) ──
  const beforeProg = (await getState()).log
  await page.evaluate(() => {
    document.querySelector('#realm .act .use').click()
    document.querySelector('#realm .act .walks').click()
    document.querySelector('#phone-btn').click()
  })
  await page.waitForTimeout(20)
  st = await getState()
  check(
    st.log.use === beforeProg.use + 1 && st.log.walks === beforeProg.walks + 1 && st.log.phone === beforeProg.phone + 1,
    `programmatic .click() fires once each (use +${st.log.use - beforeProg.use}, walks +${st.log.walks - beforeProg.walks}, phone +${st.log.phone - beforeProg.phone})`,
  )

  // ── 12. Verify touch-action: none on core mobile HUD buttons ──
  const touchActions = await page.evaluate(() => Object.fromEntries(
    ['#realm .act .use', '#realm .act .up', '#realm .act .walks', '#realm .act .toolkey', '#realm .fold'].map((sel) => [
      sel,
      getComputedStyle(document.querySelector(sel)).touchAction,
    ]),
  ))
  check(Object.values(touchActions).every((v) => v === 'none'), `core HUD buttons have touch-action: none (${JSON.stringify(touchActions)})`)
  // ── 13. A pad on a touch screen (#382: a ROG Ally, a tablet with a pad): its right stick points at a wedge ──
  const padPick = await page.evaluate(async () => {
    const pad = { index: 0, id: 'harness pad', connected: true, mapping: 'standard', axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }
    Object.defineProperty(navigator, 'getGamepads', { value: () => [pad], configurable: true })
    const ev = new Event('gamepadconnected'); Object.defineProperty(ev, 'gamepad', { value: pad }); dispatchEvent(ev)
    const c = window.__controls, tick = () => { for (const fn of window.__watchers) fn(16); c.poll(0.016); for (const fn of window.__watchers) fn(16) }
    const lb = () => { pad.buttons[4] = { pressed: true, value: 1 }; tick(); pad.buttons[4] = { pressed: false, value: 0 }; tick() }
    const before = window.__log.tool
    lb()
    const opened = window.__hud.choosing
    // (Down and left: the Laser's bay, #2407.)
    pad.axes[2] = -0.75; pad.axes[3] = 0.75
    for (let i = 0; i < 12; i++) tick()
    pad.axes[2] = 0; pad.axes[3] = 0
    tick()
    const mark = document.querySelector('.wheel.had .slot.at')
    const marked = mark ? (mark.classList.contains('mine') ? 'the held tool' : mark.textContent.trim()) : null
    lb()
    const heldEl = document.querySelector('#realm .held')
    return { before, after: window.__log.tool, opened, closed: !window.__hud.choosing, device: c.device, marked, heldTitle: heldEl?.title ?? '', heldAria: heldEl?.getAttribute('aria-label') ?? '' }
  })
  check(/\bLB\b/.test(padPick.heldTitle) && /\bLB\b/.test(padPick.heldAria) && !/\bTab\b/.test(padPick.heldTitle), `with a pad used last, the tool's key names the pad's LB, not Tab (${padPick.heldTitle})`)
  check(padPick.opened && padPick.closed && padPick.after !== padPick.before && padPick.device === 'pad', `a pad on a touch screen: LB opens the wheel, the right stick marks a wedge, LB picks it (tool ${padPick.before} → ${padPick.after}, device ${padPick.device}, marked ${padPick.marked})`)

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`FAILED\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('touch-multitouch: ok')
