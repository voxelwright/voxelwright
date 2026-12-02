// DoorSmash phone app (engine/page/delivery-ui.ts) in real headless Chromium, no GPU: the app is mounted on a
// plain page with a fake delivery controller whose `emit()` runs the same listeners the game's notify does.
//
// 1. A typed chat reply survives updates (#384): same input element, value, focus, caret, and both scrollers.
// 2. Drafts belong to their customer: switching threads neither leaks nor loses a draft; Send clears only it.
// 3. On a 390x844 touch phone every DoorSmash action key (.ds-btn) is 44 px or more both ways, also docked while
//    driving, where the reply line gives way to the quick replies; the chat input is 16 px (iOS zooms into smaller), and
//    the ✕ cancel has a name (#387). The tab bar, swatches, focus keys and cargo cells are not measured here.
// 4. A hangout row has no "GPS" key that does nothing; its tip is shown instead (#387).
//
//   node test/doorsmash-ui.mjs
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
  html, body { margin: 0; height: 100%; background: #222; }
  [data-panel="phone"] { position: fixed; left: 40px; top: 60px; width: 300px; height: 620px; display: flex; flex-direction: column; overflow: hidden; }
</style>
</head>
<body>
<div data-panel="phone"></div>
<script type="module">
  import { createDoorSmashApp } from '/page/delivery-ui.ts'
  import { CargoBay } from '/page/delivery-cargo.ts'
  import { defaultUpgrades, DELIVERY_VEHICLES } from '/page/delivery-vehicles.ts'

  const listeners = new Set()
  const sent = []
  const store = (name) => ({ id: 'st-' + name, name, address: '1 Test St', x: 0, z: 0 })
  const order = (id, customerName, n) => ({
    id, code: '#' + id, store: store('Golden Slice'), customerName, customerTrait: 'normal', restaurantTrait: 'normal',
    dropoff: { address: '500 Columbus Ave', x: 10, z: 10 }, status: 'in_transit', isSupermarket: false, shoppingList: [],
    deadlineAt: performance.now() + 600000, delayRemaining: 0, doubleParkedPickup: false, doubleParkedDropoff: false,
    unreadChat: 0, chat: Array.from({ length: n }, (_, i) => ({ from: i % 2 ? 'driver' : 'customer', text: customerName + ' message ' + i + ' — where is my food?' })),
  })
  const offer = (id) => ({ ...order(id, 'Offer ' + id, 0), status: 'offered', basePay: 7.5, upfrontTip: 2, distanceM: 640, etaSeconds: 300,
    itemSpecs: [{ kind: 'pizza', emoji: '🍕', name: 'Pizza', isLiquid: false, fragile: true }] })
  const active = [order('a1', 'Avery', 24), order('b2', 'Blake', 3)]
  const ctrl = {
    profile: { cash: 120, stars: 4.8, ratingCount: 3, likes: 12, completed: 3, doubleParks: 1, eatenCount: 0, middleFingersSent: 0,
      ownedVehicles: ['scooter'], activeVehicle: 'scooter', upgrades: Object.fromEntries(DELIVERY_VEHICLES.map((v) => [v.id, defaultUpgrades()])), recentReceipts: [] },
    rank: 'Rookie Courier', onShift: true, shift: { active: true, focus: 'citywide', startedAt: performance.now(), earnings: 12, completed: 1 },
    lastShiftSummary: null, lastReceipt: null,
    offers: [offer('o1'), offer('o2')], activeOrders: active,
    routeStops: [
      { id: 's1', x: 0, z: 0, name: 'Pickup: Golden Slice', subtitle: '1 Test St', kind: 'pickup' },
      { id: 's2', x: 9, z: 9, name: 'Deliver: Avery', subtitle: '500 Columbus Ave', kind: 'dropoff' },
    ],
    hangouts: [{ id: 'h1', name: 'Columbus Ave Courier Corner', neighborhood: 'North Beach', x: 0, z: 0, hotTip: 'Pizza surge on Columbus: double tips for 10 minutes.', surgeCategory: 'pizza', driverCount: 4, seed: 1 }],
    cargo: new CargoBay('scooter', defaultUpgrades()),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    replyToOrder(id, text) { sent.push([id, text]); active.find((o) => o.id === id)?.chat.push({ from: 'driver', text }); return true },
    sendMiddleFinger() { return true }, cancelOrder() {}, reorderStop() { return true }, acceptOffer() { return true }, declineOffer() {},
    generateOffer() {}, endShift() { return null }, startShift() { return true }, enterStore() { return true },
    moveCargoItem() { return true }, sealCargoItem() { return true }, rotateCargoItem() { return true }, eatCargoItem() { return true },
    selectOrBuyVehicle() { return { ok: true, message: '' } }, buyUpgrade() { return { ok: true, message: '' } },
    buyPaint() { return { ok: true, message: '' } }, buyLighting() { return { ok: true, message: '' } }, spawnActiveVehicle: async () => null,
  }
  const notes = []
  const ctx = { close() {}, goHome() {}, openApp() {}, notify(n) { notes.push(n) }, sfx() {}, setBadge() {}, setStatusChip() {}, driving: false }
  const panel = document.querySelector('[data-panel="phone"]')
  createDoorSmashApp(ctrl).mount(panel, ctx)
  // What the game's notify does: every listener runs (delivery.ts emit).
  window.__emit = () => { for (const fn of listeners) fn() }
  window.__ctrl = ctrl
  window.__sent = sent
  window.__notes = notes
  window.__ready = true
</script>
</body>
</html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
const open = async (contextOpts) => {
  const ctx = await browser.newContext(contextOpts)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.route('**/__doorsmash-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__doorsmash-harness__`)
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 })
  return page
}
const tab = (page, id) => page.click(`.ds-tab[data-tab="${id}"]`)

try {
  console.log('1. A typed chat reply survives updates (#384)')
  {
    const page = await open({ viewport: { width: 1280, height: 720 } })
    await tab(page, 'chat')
    await page.click('.ds-chat-input')
    await page.keyboard.type('Running late, sorry')
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft')
    await page.evaluate(() => {
      window.__inp = document.querySelector('.ds-chat-input')
      const msgs = document.querySelector('.ds-msgs')
      msgs.scrollTop = 60
      window.__msgTop = msgs.scrollTop
    })
    // A customer writes and the app updates, twice, while the player is typing.
    await page.evaluate(() => {
      window.__ctrl.activeOrders[0].chat.push({ from: 'customer', text: 'Hello??' })
      window.__emit()
      window.__emit()
    })
    const after = await page.evaluate(() => {
      const inp = document.querySelector('.ds-chat-input')
      return {
        same: inp === window.__inp,
        connected: window.__inp.isConnected,
        focused: document.activeElement === inp,
        value: inp?.value,
        caret: [inp?.selectionStart, inp?.selectionEnd],
        msgTop: document.querySelector('.ds-msgs')?.scrollTop,
        wantTop: window.__msgTop,
        msgCount: document.querySelectorAll('.ds-msg').length,
      }
    })
    check(after.msgCount === 25, `the new message is shown (${after.msgCount} bubbles)`)
    check(after.same && after.connected, `the input is the same element, still attached (same ${after.same}, attached ${after.connected})`)
    check(after.focused, 'the input keeps focus')
    check(after.value === 'Running late, sorry', `the typed reply is kept ("${after.value}")`)
    check(after.caret[0] === 13 && after.caret[1] === 13, `the caret stays mid-string at 13 (${after.caret})`)
    check(after.wantTop > 0 && Math.abs(after.msgTop - after.wantTop) <= 1, `the message list keeps its scroll (${after.msgTop} of ${after.wantTop})`)
    await page.keyboard.type('X')
    const typed = await page.evaluate(() => document.querySelector('.ds-chat-input')?.value)
    check(typed === 'Running late,X sorry', `typing goes on where the caret was ("${typed}")`)

    // At the bottom of the thread, a new message keeps the newest in view.
    await page.evaluate(() => {
      const msgs = document.querySelector('.ds-msgs')
      msgs.scrollTop = msgs.scrollHeight
      window.__ctrl.activeOrders[0].chat.push({ from: 'customer', text: 'Last one' })
      window.__emit()
    })
    const bottom = await page.evaluate(() => { const m = document.querySelector('.ds-msgs'); return m.scrollHeight - m.clientHeight - m.scrollTop })
    check(bottom <= 2, `a thread read to the bottom stays at the bottom (${bottom.toFixed(1)} px short)`)

    // The tab's own scroller keeps its place across an update.
    await tab(page, 'garage')
    const garage = await page.evaluate(() => {
      const s = document.querySelector('.ds-scroll')
      s.scrollTop = 300
      const want = s.scrollTop
      window.__emit()
      return { want, got: document.querySelector('.ds-scroll').scrollTop }
    })
    check(garage.want > 0 && Math.abs(garage.got - garage.want) <= 1, `the Garage list keeps its scroll across an update (${garage.got} of ${garage.want})`)

    console.log('2. Drafts belong to their customer')
    await tab(page, 'chat')
    const back = await page.evaluate(() => document.querySelector('.ds-chat-input')?.value)
    check(back === 'Running late,X sorry', `the draft survives a trip to another tab ("${back}")`)
    await page.click('.ds-btns .ds-btn:has-text("Blake")')
    const blake = await page.evaluate(() => document.querySelector('.ds-chat-input')?.value)
    check(blake === '', `Blake's thread does not show Avery's draft ("${blake}")`)
    await page.click('.ds-chat-input')
    await page.keyboard.type('Two minutes')
    await page.keyboard.press('Enter')
    const sentB = await page.evaluate(() => ({ sent: window.__sent.slice(-1)[0], value: document.querySelector('.ds-chat-input')?.value }))
    check(sentB.sent?.[0] === 'b2' && sentB.sent?.[1] === 'Two minutes' && sentB.value === '', `Send goes to Blake and clears his draft (${JSON.stringify(sentB)})`)
    await page.click('.ds-btns .ds-btn:has-text("Avery")')
    const avery = await page.evaluate(() => document.querySelector('.ds-chat-input')?.value)
    check(avery === 'Running late,X sorry', `Avery's draft is still there ("${avery}")`)
    await page.context().close()
  }

  console.log('3. Touch sizes on a 390x844 phone (#387)')
  {
    const page = await open({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
    check(coarse, '(pointer: coarse) matches, so the sizes below are the touch ones')
    const measure = async (docked) => {
      if (docked) await page.evaluate(() => document.querySelector('[data-panel="phone"]').classList.add('mobile-drive-dock'))
      const small = []
      let count = 0
      for (const id of ['orders', 'route', 'cargo', 'chat', 'garage']) {
        await tab(page, id)
        const rows = await page.evaluate(() => [...document.querySelectorAll('.ds-app .ds-btn')].filter((b) => b.getClientRects().length > 0).map((b) => {
          const r = b.getBoundingClientRect()
          return { t: b.textContent.trim().slice(0, 20), w: r.width, h: r.height }
        }))
        count += rows.length
        for (const r of rows) if (r.w < 44 || r.h < 44) small.push(`${id}:"${r.t}" ${r.w.toFixed(0)}x${r.h.toFixed(0)}`)
      }
      return { count, small }
    }
    const loose = await measure(false)
    check(loose.count > 20 && loose.small.length === 0, `all ${loose.count} action keys (.ds-btn) are 44x44 or more (${loose.small.slice(0, 8).join(', ') || 'none smaller'})`)
    const docked = await measure(true)
    check(docked.count > 20 && docked.small.length === 0, `docked while driving, all ${docked.count} action keys (.ds-btn) are 44x44 or more (${docked.small.slice(0, 8).join(', ') || 'none smaller'})`)
    await tab(page, 'chat')
    const dockedLine = await page.evaluate(() => ({
      line: getComputedStyle(document.querySelector('.ds-chat-form')).display,
      quick: document.querySelectorAll('.ds-app .q-omw, .ds-app .q-got').length,
    }))
    check(dockedLine.line === 'none' && dockedLine.quick === 2, `docked while driving, the reply line gives way and the quick replies stay (${JSON.stringify(dockedLine)})`)
    await page.evaluate(() => document.querySelector('[data-panel="phone"]').classList.remove('mobile-drive-dock'))
    const input = await page.evaluate(() => {
      const el = document.querySelector('.ds-chat-input')
      return { font: parseFloat(getComputedStyle(el).fontSize), h: el.getBoundingClientRect().height }
    })
    check(input.font >= 16 && input.h >= 44, `the chat input is 16 px text, 44 px tall (${input.font} px, ${input.h.toFixed(0)} px)`)
    await tab(page, 'orders')
    const cancel = await page.getByRole('button', { name: 'Cancel order' }).count()
    check(cancel === 2, `each active order has a "Cancel order" key by name (${cancel})`)
    await page.context().close()
  }

  console.log('4. Hangouts (#387)')
  {
    const page = await open({ viewport: { width: 1280, height: 720 } })
    await tab(page, 'route')
    const hang = await page.evaluate(() => {
      const card = [...document.querySelectorAll('.ds-card')].find((c) => c.textContent.includes('Hangout'))
      return { keys: [...card.querySelectorAll('button')].map((b) => b.textContent.trim()), text: card.textContent }
    })
    check(!hang.keys.includes('GPS'), `no hangout key claims to route when it cannot (${JSON.stringify(hang.keys)})`)
    check(hang.text.includes('Pizza surge on Columbus'), 'the hangout tip is shown in its row')
    await page.context().close()
  }
  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) {
  console.error(`FAILED (${failures.length})\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('doorsmash-ui: ok')
