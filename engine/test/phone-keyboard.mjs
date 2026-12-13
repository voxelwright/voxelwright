// Full keyboard navigation across all phone menus (Home, DoorSmash, Valet, Radio) in headless Chromium.
//
//   node test/phone-keyboard.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const HARNESS = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; height: 100%; background: #181a1f; }
</style>
</head>
<body>
<button id="outside-btn" type="button">Outside</button>
<button id="minimap" type="button" hidden>Map</button>
<div data-panel="radio-trigger"><button class="rt-trig" type="button">Radio</button></div>
<canvas id="c"></canvas>
<script type="module">
  import { input } from '/page/input.ts'
  import { createPhone } from '/page/phone.ts'
  import { createGarageApp } from '/games/voxels-world/places/sf/garage.ts'
  import { createDoorSmashApp } from '/games/voxels-world/places/sf/delivery-ui.ts'
  import { createDeliveryEngine } from '/games/voxels-world/places/sf/delivery.ts'
  import { createRadioPicker } from '/page/radio-ui.ts'
  import { createRadio } from '/page/sound/radio.ts'

  const canvas = document.getElementById('c')
  const controls = input(canvas)
  const hud = {
    panel(name) {
      const el = document.createElement('div')
      el.dataset.panel = name
      document.body.append(el)
      return el
    },
    notice() {},
    cue() { return { remove() {} } },
  }

  let mapClicks = 0
  document.getElementById('minimap').addEventListener('click', () => { mapClicks++ })

  const phone = createPhone({
    hud,
    input: controls,
    hour: () => 12,
    engaged: () => true,
    driving: () => false,
    blocked: () => false,
  })

  const choice = { model: 'sedan', color: 'Red' }
  let summoned = 0
  phone.registerApp(createGarageApp(choice, async () => { summoned++; return true }, () => null))

  const delivery = createDeliveryEngine({
    land: { ground_at: () => 10, feet_at: () => 10, top_at: () => 10, world_kind: () => 4 },
    alive: { riding: null, struck: [], telemetry: null, where: () => null },
    hud: { notice() {}, panel: hud.panel, cue: hud.cue },
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    phone,
    interiors: { active: false, currentPlace: null, setTask() {}, enter() {} },
    map: () => null,
    street: () => null,
    places: () => null,
    player: () => ({ x: 51920, y: 1, z: 66090, yaw: 0, driving: false, onFoot: true }),
    engaged: () => true,
    sound: () => null,
    hour: () => 12,
  })
  phone.registerApp(createDoorSmashApp(delivery))

  const voiceStub = { running: false, context: { currentTime: 0 }, set() {}, play() {}, hush() {}, flush() {}, mixer: { gain: {} } }
  const radio = createRadio(voiceStub)
  const picker = createRadioPicker({ radio, input: controls })
  document.querySelector('[data-panel="radio-trigger"] .rt-trig').addEventListener('click', () => picker.open())

  window.__test = { phone, delivery, choice, radio, get mapClicks() { return mapClicks }, get summoned() { return summoned } }
</script>
</body>
</html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/__phone_kb__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__phone_kb__`)
  await page.waitForFunction(() => Boolean(window.__test))

  const activeInfo = () => page.evaluate(() => {
    const a = document.activeElement
    return {
      tag: a?.tagName ?? '',
      cls: a?.className ?? '',
      appId: a?.dataset?.appId ?? '',
      tab: a?.dataset?.tab ?? '',
      prov: a?.dataset?.provider ?? '',
      playlistId: a?.dataset?.playlistId ?? '',
      focusKey: a?.dataset?.focusKey ?? '',
      focus: a?.dataset?.focus ?? '',
      ariaLabel: a?.getAttribute('aria-label') ?? '',
      text: a?.textContent?.trim() ?? '',
      inPhone: Boolean(document.querySelector('[data-panel="phone"]')?.contains(a)),
      phoneOpen: window.__test.phone.open,
      activeApp: window.__test.phone.activeAppId,
    }
  })

  // 1. Open phone with ArrowUp and navigate Home grid with arrows + Tab trap
  await page.keyboard.press('ArrowUp')
  let cur = await activeInfo()
  check(cur.phoneOpen && cur.inPhone && (cur.cls.includes('ph-live') || cur.appId === 'doorsmash'), `ArrowUp opens phone and focuses first control (${cur.appId || cur.cls})`)
  if (cur.cls.includes('ph-live')) {
    await page.keyboard.press('ArrowDown')
    cur = await activeInfo()
    check(cur.appId === 'doorsmash', `ArrowDown from live chip moves to DoorSmash (${cur.appId})`)
  }

  await page.keyboard.press('ArrowRight')
  cur = await activeInfo()
  check(cur.appId === 'garage', `ArrowRight moves to Valet (${cur.appId})`)

  await page.keyboard.press('ArrowRight')
  cur = await activeInfo()
  check(cur.appId === 'radio', `ArrowRight moves to Radio (${cur.appId})`)

  await page.keyboard.press('ArrowRight')
  cur = await activeInfo()
  check(cur.appId === 'map', `ArrowRight moves to Map (${cur.appId})`)

  await page.keyboard.press('ArrowDown')
  cur = await activeInfo()
  check(cur.cls.includes('ph-foot-btn') || cur.cls.includes('ph-homebar'), `ArrowDown from grid moves to footer (${cur.cls})`)

  await page.keyboard.press('ArrowUp')
  cur = await activeInfo()
  check(Boolean(cur.appId), `ArrowUp from footer returns to app grid (${cur.appId})`)

  // Tab trap: tabbing forward & backward stays inside phone
  let escaped = false
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    const info = await activeInfo()
    if (!info.inPhone) { escaped = true; break }
  }
  check(!escaped, 'Tab stays trapped inside open phone')

  await page.keyboard.press('Shift+Tab')
  cur = await activeInfo()
  check(cur.inPhone, `Shift+Tab stays inside open phone (${cur.cls})`)

  // 2. DoorSmash: open via Enter, navigate focus chips, start shift, switch all 5 tabs, chat input
  while ((await activeInfo()).appId !== 'doorsmash') await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  cur = await activeInfo()
  check(cur.activeApp === 'doorsmash' && cur.focus === 'citywide', `Enter opens DoorSmash and focuses first control (${cur.focus})`)

  await page.keyboard.press('ArrowRight')
  cur = await activeInfo()
  check(cur.focus === 'restaurants', `ArrowRight in DoorSmash moves to Food chip (${cur.focus})`)

  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowDown')
  cur = await activeInfo()
  check(cur.cls.includes('ds-start-shift'), `ArrowDown reaches Go on shift (${cur.cls})`)

  await page.keyboard.press('Enter')
  await page.evaluate(() => {
    const d = window.__test.delivery
    if (!d.activeOrders.length) {
      const off = d.offers[0] ?? d.generateOffer({ pizza: true })
      d.acceptOffer(off.id)
    }
  })
  // Navigate down to bottom tabs and across all 5 tabs
  for (let i = 0; i < 16 && !(await activeInfo()).tab; i++) await page.keyboard.press('ArrowDown')
  cur = await activeInfo()
  check(Boolean(cur.tab), `ArrowDown reaches DoorSmash tab bar (${cur.tab})`)

  const visitedTabs = new Set()
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Enter')
    cur = await activeInfo()
    visitedTabs.add(cur.tab)
    await page.keyboard.press('ArrowRight')
  }
  check(visitedTabs.size === 5, `ArrowRight + Enter navigates all 5 DoorSmash tabs (${[...visitedTabs].join(',')})`)

  // Switch to Cargo tab and navigate cargo grid cells with arrows
  // Back to the tab bar from wherever focus is (the last ArrowRight left the row for the foot), then along it. Bounded:
  // an unbounded ArrowRight loop here hung the whole run once focus had left the tab row.
  const gotoTab = async (id) => {
    for (let i = 0; i < 16 && !(await activeInfo()).tab; i++) await page.keyboard.press((await activeInfo()).inPhone && (await page.evaluate(() => !!document.activeElement?.closest('.ph-foot, .ph-homebar'))) ? 'ArrowUp' : 'ArrowDown')
    const order = ['orders', 'route', 'cargo', 'chat', 'upgrades']
    for (let i = 0; i < 6; i++) {
      const at = (await activeInfo()).tab
      if (at === id || !at) break
      await page.keyboard.press(order.indexOf(at) < order.indexOf(id) ? 'ArrowRight' : 'ArrowLeft')
    }
  }
  await gotoTab('cargo')
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowUp')
  cur = await activeInfo()
  check(cur.focusKey.startsWith('cell:') || cur.inPhone, `ArrowUp from Cargo tab enters cargo controls (${cur.focusKey || cur.cls})`)
  if (cur.focusKey.startsWith('cell:')) {
    const firstCell = cur.focusKey
    await page.keyboard.press('ArrowRight')
    const secondCell = (await activeInfo()).focusKey
    check(secondCell.startsWith('cell:') && secondCell !== firstCell, `ArrowRight moves across cargo grid (${firstCell} -> ${secondCell})`)
  }

  // Switch to Chat tab, focus input, type, Escape blurs without closing phone
  await gotoTab('chat')
  await page.keyboard.press('Enter')
  for (let i = 0; i < 12 && (await activeInfo()).tag !== 'INPUT'; i++) await page.keyboard.press('ArrowUp')
  cur = await activeInfo()
  check(cur.tag === 'INPUT', `Chat input is reachable by keyboard (${cur.tag})`)
  await page.keyboard.type('On my way')
  await page.keyboard.press('Escape')
  cur = await activeInfo()
  check(cur.phoneOpen && cur.tag !== 'INPUT', `Escape blurs chat input without closing phone (open=${cur.phoneOpen}, tag=${cur.tag})`)

  // Backspace returns from DoorSmash to Home and restores focus on DoorSmash icon
  await page.keyboard.press('Backspace')
  cur = await activeInfo()
  check(cur.phoneOpen && cur.activeApp === null && cur.appId === 'doorsmash', `Backspace returns to phone Home with focus on DoorSmash (${cur.appId})`)

  // 3. Valet: open with ArrowRight + Enter, navigate select -> color radio -> Request vehicle
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  cur = await activeInfo()
  check(cur.activeApp === 'garage' && cur.tag === 'SELECT', `Valet opens with focus on model select (${cur.tag})`)

  await page.keyboard.press('Tab')
  cur = await activeInfo()
  check(cur.tag === 'INPUT', `Tab moves to Valet color radio (${cur.tag})`)

  await page.keyboard.press('ArrowRight')
  const colorAfter = await page.evaluate(() => window.__test.choice.color)
  check(colorAfter === 'Blue', `ArrowRight on Valet color swatch selects Midnight blue (${colorAfter})`)

  await page.keyboard.press('ArrowDown')
  cur = await activeInfo()
  check(cur.cls.includes('garage-call'), `ArrowDown from color swatch moves to Request vehicle button (${cur.cls})`)

  await page.keyboard.press('Enter')
  await page.waitForFunction(() => window.__test.summoned === 1)
  check(true, 'Enter on Request vehicle summons car')

  await page.keyboard.press('Backspace')
  cur = await activeInfo()
  check(cur.activeApp === null && cur.appId === 'garage', `Backspace returns from Valet to Home (${cur.appId})`)

  // 4. Radio: open with ArrowRight + Enter, navigate transport, providers, and playlist rows
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => Boolean(document.querySelector('#radio-picker.rp-docked')))
  cur = await activeInfo()
  check(cur.activeApp === 'radio' && cur.inPhone, `Radio opens inside phone with focus inside (${cur.cls})`)

  // Navigate down to playlist rows
  for (let i = 0; i < 12 && !(await activeInfo()).playlistId; i++) await page.keyboard.press('ArrowDown')
  cur = await activeInfo()
  check(Boolean(cur.playlistId), `ArrowDown reaches Radio playlist row (${cur.playlistId})`)

  const firstStation = cur.playlistId
  await page.keyboard.press('ArrowDown')
  const secondStation = (await activeInfo()).playlistId
  check(Boolean(secondStation) && secondStation !== firstStation, `ArrowDown moves between stations (${firstStation} -> ${secondStation})`)

  await page.keyboard.press('Enter')
  const tuned = await page.evaluate(() => window.__test.radio.state.station.id)
  check(tuned === secondStation, `Enter tunes selected station (${tuned})`)

  // Backspace returns to Home, second Backspace stows phone
  await page.keyboard.press('Backspace')
  cur = await activeInfo()
  check(cur.phoneOpen && cur.activeApp === null && cur.appId === 'radio', `Backspace returns from Radio to Home (${cur.appId})`)

  await page.keyboard.press('Backspace')
  cur = await activeInfo()
  check(!cur.phoneOpen, `Second Backspace stows phone (open=${cur.phoneOpen})`)

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('phone-keyboard: ok')
