// DoorSmash phone app (games/voxels-world/places/sf/delivery-ui.ts) in real headless Chromium, no GPU: the app is mounted on a
// plain page with a real `createDeliveryEngine` controller so controller additions cannot rot the harness.
//
// 1. A typed chat reply survives updates (#384): same input element, value, focus, caret, and both scrollers.
// 2. Drafts belong to their customer: switching threads neither leaks nor loses a draft; Send clears only it.
// 3. On a 390x844 touch phone every DoorSmash action key (.ds-btn) is 44 px or more both ways, also docked while
//    driving, where the reply line gives way to the quick replies; the chat input is 16 px (iOS zooms into smaller), and
//    the ✕ cancel has a name (#387). The tab bar, swatches, focus keys and cargo cells are not measured here.
// 4. A hangout row has no "GPS" key that does nothing; its tip is shown instead (#387).
//
//   node test/doorsmash-ui.mjs
import { loadPlaywright } from '../../../engine/test/kit.mjs'
const { chromium } = await loadPlaywright()
import { serve } from '../../../engine/test/kit.mjs'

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
  import { createDoorSmashApp } from '/games/voxels-world/places/sf/delivery-ui.ts'
  import { createDeliveryEngine } from '/games/voxels-world/places/sf/delivery.ts'

  const listeners = new Set()
  const sent = []
  const notes = []
  const real = createDeliveryEngine({
    land: { ground_at: () => 10, feet_at: () => 10, top_at: () => 10, world_kind: () => 4 },
    alive: { riding: null, struck: [], telemetry: null, where: () => null },
    hud: { notice(msg) { notes.push(msg) }, panel() { return document.createElement('div') }, cue() { return { remove() {} } } },
    pieces: { add() { return { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() {} } } },
    phone: { setStatusChip() {}, notify(n) { notes.push(n) }, dismissNotification() {} },
    map: () => null,
    street: () => null,
    places: () => null,
    player: () => ({ x: 51920, y: 1, z: 66090, yaw: 0, driving: false, onFoot: true }),
    engaged: () => true,
    sound: () => null,
    hour: () => 12,
  })
  real.startShift()
  for (let i = 0; i < 2; i++) {
    const off = real.offers[0] ?? real.generateOffer({ pizza: true })
    real.acceptOffer(off.id)
  }
  while (real.offers.length < 2) real.generateOffer({ pizza: true })

  const [averyOrder, blakeOrder] = real.activeOrders
  averyOrder.customerName = 'Avery'
  averyOrder.chat.length = 0
  for (let i = 0; i < 24; i++) {
    averyOrder.chat.push({ id: 'm-a-' + i, from: i % 2 ? 'driver' : 'customer', text: 'Avery message ' + i + ' — where is my food?', atMs: i * 1000 })
  }
  blakeOrder.customerName = 'Blake'
  blakeOrder.chat.length = 0
  for (let i = 0; i < 3; i++) {
    blakeOrder.chat.push({ id: 'm-b-' + i, from: i % 2 ? 'driver' : 'customer', text: 'Blake message ' + i + ' — where is my food?', atMs: i * 1000 })
  }

  // Inherit the full real DeliveryController so new methods/getters (e.g. orderRemainingSeconds) cannot rot out of the harness.
  const ctrl = Object.create(real)
  ctrl.subscribe = (fn) => {
    listeners.add(fn)
    const unsub = real.subscribe(fn)
    return () => { listeners.delete(fn); unsub() }
  }
  ctrl.replyToOrder = (id, text) => {
    sent.push([id, text])
    return real.replyToOrder(id, text)
  }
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
    await tab(page, 'orders')
    check(await page.locator('.ds-chat-btn').count() === 2 && !await page.locator('[data-focus-key^="enter:"]').count(),
      'both accepted orders keep chat available without offering remote shop entry')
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
    await tab(page, 'upgrades')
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
    const sentB = await page.evaluate(() => ({ sent: window.__sent.slice(-1)[0], blakeId: window.__ctrl.activeOrders[1]?.id, value: document.querySelector('.ds-chat-input')?.value }))
    check(sentB.sent?.[0] === sentB.blakeId && sentB.sent?.[1] === 'Two minutes' && sentB.value === '', `Send goes to Blake and clears his draft (${JSON.stringify(sentB)})`)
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
      for (const id of ['orders', 'route', 'cargo', 'chat', 'upgrades']) {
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
      return { keys: [...card.querySelectorAll('button')].map((b) => b.textContent.trim()), text: card.textContent, expectedTip: window.__ctrl.hangouts[0].hotTip }
    })
    check(!hang.keys.includes('GPS'), `no hangout key claims to route when it cannot (${JSON.stringify(hang.keys)})`)
    check(hang.text.includes(hang.expectedTip), 'the hangout tip is shown in its row')
    await page.context().close()
  }

  console.log('5. Delivery upgrades for any player vehicle & shared money balance (#1087)')
  {
    const page = await open({ viewport: { width: 1280, height: 720 } })
    await page.evaluate(async () => {
      const { wallet } = await import('/page/money.ts')
      wallet.reset(500)
    })
    await tab(page, 'upgrades')
    const opts = await page.locator('.ds-select option').evaluateAll((els) => els.map((o) => o.value))
    check(opts[0] === 'scooter' && opts.includes('pious') && opts.includes('suv') && !opts.includes('moped') && !opts.includes('prius') && !opts.includes('turbo'),
      `Upgrades vehicle selector lists free scooter + core fleet without retired bespoke vehicles (${opts.join(', ')})`)
    await page.locator('.ds-select').selectOption('pious')
    await page.locator('button[data-focus-key="upgrade:cargoRack"]').click()
    const afterBuy = await page.evaluate(async () => {
      const { save } = await import('/page/save.ts')
      return {
        cashText: document.querySelector('.ds-pill.cash')?.textContent,
        savedBalance: save.get('money')?.balance,
        piousRack: window.__ctrl.upgradesFor('pious').cargoRack,
        scooterRack: window.__ctrl.upgradesFor('scooter').cargoRack,
      }
    })
    check(afterBuy.savedBalance === 390 && afterBuy.cashText === '$390' && afterBuy.piousRack === 1 && afterBuy.scooterRack === 0,
      `buying a delivery upgrade for Kensho Pious debits unified save.ts balance and scopes to that vehicle (${JSON.stringify(afterBuy)})`)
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
