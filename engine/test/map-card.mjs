// BayOS Full-Screen World Map (#1340) & indoors minimap verification (page/minimap.ts, map-search.ts, world-map-ui.ts),
// under real DOM presses, drags, and keyboard shortcuts in headless Chromium with NO GPU and NO world:
//   - standing in a shop puts no store floorplan or "STORE RADAR" label on #minimap (#1295);
//   - opening World Map sets html[data-vx-modal-open="1"] (suppressing #minimap/HUD) & data-vx-surface="software";
//   - clicking/tapping anywhere immediately activates the GPS route (`Route active · <dist> · <eta>`) with direct
//     Vermilion `FAST TRAVEL` CTA and zero "Set Route" double-confirm;
//   - dynamic DoorSmash filter chip prepends ONLY during active delivery shifts and hides when off-shift;
//   - desktop (1280x720): top-left stationary Selected Location Card, top-right dynamic `× Close [M]` pill,
//     bottom-right Vermilion `3D`/`2D` capsule, bottom-center unclipped Quick-Jump Bar + interaction hint;
//   - mobile portrait (390x844) & landscape (844x390): unified top search bar + integrated Close, 2-phase 1:1
//     swipeable bottom sheet across Dismissed (`Quick Jump ⌃`) <-> Peek <-> ~52% Half-Sheet (address, Garage
//     service tags `Free Respray` / `Clear Wanted Heat`, `QUICK JUMP` list), pull-down clears selection,
//     and keyboard-aware `visualViewport` hiding of sheet & right control capsule;
//   - keyboard shortcuts: `/` focuses search, `Space` fast-travels when routed, `Backspace`/`Delete` clears route,
//     `M`/`Esc`/`B` closes map cleanly.
//
//   node test/map-card.mjs
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html data-hud class="arrived"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { margin: 0; height: 100%; background: #121215 } [hidden] { display: none !important }</style></head>
<body>
<div data-panel="drive-hud" style="position:fixed;right:12px;bottom:12px;width:90px;height:40px;background:#222">HUD</div>
<script type="module">
  // Pure CPU headless harness: no WebGPU device or GPU context.
  for (const name of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage']) globalThis[name] ??= new Proxy({}, { get: () => 1 })
  const nothing = new Proxy(function () {}, {
    get: (_, key) => key === 'then' ? undefined : String(key).endsWith('Async') ? () => Promise.resolve(nothing) : nothing,
    apply: () => nothing,
  })
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) { return kind === 'webgpu' ? null : getContext.call(this, kind, ...rest) }
  const written = window.__written = []
  const fillText = CanvasRenderingContext2D.prototype.fillText
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) { written.push(String(text)); return fillText.call(this, text, ...rest) }

  // Controllable visualViewport shim for headless mobile virtual-keyboard tests.
  let mockVvH = null
  const vvListeners = new Map()
  const origVv = window.visualViewport
  const vvProxy = {
    get height() { return mockVvH ?? (origVv?.height ?? window.innerHeight) },
    get width() { return origVv?.width ?? window.innerWidth },
    get offsetTop() { return 0 },
    get offsetLeft() { return 0 },
    addEventListener(type, fn) {
      let set = vvListeners.get(type)
      if (!set) vvListeners.set(type, (set = new Set()))
      set.add(fn)
    },
    removeEventListener(type, fn) { vvListeners.get(type)?.delete(fn) },
  }
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vvProxy })
  window.__setVisualViewportHeight = (h) => {
    mockVvH = h
    for (const fn of vvListeners.get('resize') ?? []) fn(new Event('resize'))
  }

  const { createMapSystem } = await import('/page/minimap.ts')
  const { buildTownMap } = await import('/page/nav-data.ts')
  const { actions } = await import('/page/actions.ts')
  window.__actions = actions
  const town = buildTownMap({ ground_at: () => 50, feet_at: () => 50, top_at: () => 4, paving_at: () => 1 }, 0, 0)
  // Add the 4 flagship BayOS Quick-Jump landmarks inside the town bounds for desktop & mobile sheet verification.
  town.places.push(
    { name: 'Golden Gate Bridge', x: -320, z: -260, kind: 'landmark', featured: true },
    { name: 'Transamerica Pyramid', x: 180, z: -120, kind: 'landmark', featured: true },
    { name: 'Salesforce Tower', x: 240, z: 160, kind: 'landmark', featured: true },
    { name: 'Pier 39', x: -80, z: -310, kind: 'landmark', featured: true },
    { name: 'Washington Square', x: 90, z: -190, kind: 'park', featured: true },
  )
  const visits = window.__visits = []
  // Keys arrive as input.ts delivers them: one window listener (older than the map) hands each to the mode on top,
  // and with no mode up the map key opens the map. A second listener in the map would run a key twice.
  const modes = []
  addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement) return
    const top = modes[modes.length - 1]
    if (top) top.key?.(e.code, e)
    else if (e.code === 'KeyM') window.__map.toggle()
  })
  const map = window.__map = createMapSystem({
    device: nothing, format: 'bgra8unorm',
    input: { push: (mode) => { modes.push(mode); return () => { const i = modes.indexOf(mode); if (i >= 0) modes.splice(i, 1) } } }, hud: { notice() {} },
    day: () => 1, engaged: () => true, paused: () => false,
    player: () => ({ x: 0, y: 6, z: 0, yaw: 0, speed: 0, driving: false, flying: false, drifting: false, slip: 0 }),
    onVisit: (x, z, name) => { visits.push({ x, z, name }) },
    markers: () => [{ x: 140, z: 120, name: 'Pacific Auto Repair', colour: '#FF9F2E', glyph: 'M21 6.5a5 5 0 0 1-6.8 6.4L7.2 20a2.1 2.1 0 0 1-3-3l7.1-7a5 5 0 0 1 6.4-6.8z' }],
    interior: () => ({ widthM: 12, depthM: 14, playerX: 6, playerZ: 3, playerYaw: 0, storeName: 'Corner Market', fixtures: [{ x: 4, z: 6, hw: 1, hd: 2, kind: 'aisle' }], targets: [], exitX: 6, exitZ: 0 }),
  })
  map.setMapData(town)
  map.setPlacesData({
    version: 1,
    frame: 'town',
    styles: [],
    plazas: [],
    shops: [
      { n: 'Pacific Auto Repair', c: 'service', t: 'BODY SHOP & RESPRAY', x: 140, z: 120, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '1200 South Van Ness Ave' },
      { n: 'Mission Collision Center', c: 'service', t: 'AUTO BODY', x: -180, z: 160, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '2140 Mission St' },
      { n: 'Bayview Body Works', c: 'service', t: 'COLLISION', x: 220, z: -140, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '4500 3rd St' },
      { n: 'Golden Gate Auto Care', c: 'service', t: 'MECHANIC', x: -240, z: -180, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '1900 Lombard St' },
      { n: 'Sunset Tire & Brake', c: 'service', t: 'AUTO SERVICE', x: -290, z: 120, nx: 0, nz: 1, w: 8, sw: 4, h: 3, s: 0, p: 'b', bl: 0, a: '2310 Irving St' },
    ],
  })
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] })
const errors = []
const openPage = async (options) => {
  const ctx = await browser.newContext(options)
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.route('**/__map-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await p.goto(`${server.url}/__map-harness__`)
  await p.waitForFunction(() => window.__ready === true, null, { timeout: 30_000 })
  return p
}

const cardState = (p) => p.evaluate(() => {
  const wm = document.querySelector('#world-map')
  const card = document.querySelector('#world-map .wm-route-card')
  const box = card.getBoundingClientRect()
  const qjPill = document.querySelector('#world-map .wm-qj-pill')
  const tools = document.querySelector('#world-map .wm-tools')
  const pills = [...document.querySelectorAll('#world-map .wm-cat-pill')].map((el) => ({ cat: el.dataset.cat, text: el.textContent.trim() }))
  const tags = [...document.querySelectorAll('#world-map .wm-service-tag')].filter((el) => el.checkVisibility()).map((el) => el.textContent.trim())
  const qjRows = [...document.querySelectorAll('#world-map .wm-qj-row')].filter((el) => el.checkVisibility()).map((el) => ({
    name: el.querySelector('.wm-qj-row-name')?.textContent?.trim(),
    dist: el.querySelector('.wm-qj-row-dist')?.textContent?.trim(),
  }))
  return {
    open: window.__map.open,
    modalAttr: document.documentElement.getAttribute('data-vx-modal-open'),
    surface: wm.getAttribute('data-vx-surface'),
    minimapOpacity: Number(getComputedStyle(document.querySelector('#minimap')).opacity),
    hudOpacity: Number(getComputedStyle(document.querySelector('[data-panel="drive-hud"]')).opacity),
    destination: window.__map.destination,
    routeM: Math.round(window.__map.route?.totalM ?? 0),
    shown: card.checkVisibility(),
    sheet: card.dataset.sheet,
    sheetState: window.__map.sheetState,
    qjPillShown: qjPill.checkVisibility(),
    toolsShown: tools.checkVisibility(),
    kbdOpen: wm.classList.contains('kbd-open'),
    buttons: [...card.querySelectorAll('button')].filter((b) => b.checkVisibility() && !b.classList.contains('wm-sheet-grab') && !b.classList.contains('wm-qj-row')).map((b) => b.textContent.trim()),
    grabVisible: document.querySelector('#world-map .wm-sheet-grab').checkVisibility(),
    meta: document.querySelector('#world-map .wm-route-meta')?.textContent?.trim() ?? '',
    words: card.innerText,
    tags,
    qjRows,
    pills,
    box: [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)],
    visits: window.__visits.length,
  }
})

try {
  // ── 1. Desktop (1280 x 720) ──
  console.log('\ndesk 1280 x 720')
  {
    const p = await openPage({ viewport: { width: 1280, height: 720 } })

    // Indoors minimap check
    await p.evaluate(async () => {
      for (let i = 0; i < 6; i++) { window.__map.frame(0.05); await new Promise((r) => setTimeout(r, 30)) }
    })
    const indoors = await p.evaluate(() => ({ w: document.querySelector('#minimap').clientWidth, radar: window.__written.filter((t) => /STORE|CHECKOUT/.test(t)) }))
    check(indoors.w >= 96 && indoors.radar.length === 0, `in a shop the minimap (${indoors.w} px wide) writes no store label`)

    // Open World Map -> modal HUD suppression + BayOS surface isolation + desktop chrome
    await p.evaluate(() => window.__map.toggle(true))
    // (The minimap fades out in 240 ms from the next frame on, minimap.css: looked at after 250 it was now and then at 0.001.)
    await p.waitForTimeout(400)
    const open = await cardState(p)
    check(open.modalAttr === '1' && open.minimapOpacity === 0 && open.hudOpacity === 0,
      `opening World Map sets data-vx-modal-open="1" and suppresses #minimap & HUD (modal=${open.modalAttr}, mm=${open.minimapOpacity}, hud=${open.hudOpacity})`)
    check(open.surface === 'software', `World Map isolates from hardware craft themes (data-vx-surface="${open.surface}")`)
    check(!open.destination && !open.shown && !open.qjPillShown, 'desktop map opens clean with no destination card and no mobile pill')

    // Top-right Close [M] dynamic key + bottom-center unclipped Quick-Jump Bar + Vermilion 2D/3D capsule
    const deskChrome = await p.evaluate(() => {
      const closeBtn = document.querySelector('#world-map .wm-close')
      const dock = document.querySelector('#world-map .wm-dock')
      const places = document.querySelector('#world-map .wm-places')
      const chips = [...document.querySelectorAll('#world-map .wm-chip')].map((b) => b.textContent.trim())
      const hint = document.querySelector('#world-map .wm-hint')?.textContent?.trim() ?? ''
      const active2dBg = getComputedStyle(document.querySelector('#world-map .wm-2d')).backgroundColor
      return {
        closeText: closeBtn.textContent.replace(/\s+/g, ' ').trim(),
        closeKey: closeBtn.querySelector('kbd')?.textContent?.trim(),
        dockVisible: dock.checkVisibility(),
        unclipped: places.scrollWidth <= places.clientWidth + 2,
        firstFour: chips.slice(0, 4),
        hint,
        active2dBg,
      }
    })
    check(deskChrome.closeKey === 'M' && /Close/.test(deskChrome.closeText), `top-right Close pill reads dynamic key from actions.ts (${JSON.stringify(deskChrome.closeText)})`)
    check(
      deskChrome.dockVisible &&
      deskChrome.unclipped &&
      JSON.stringify(deskChrome.firstFour) === JSON.stringify(['Golden Gate Bridge', 'Transamerica Pyramid', 'Salesforce Tower', 'Pier 39']),
      `bottom-center Quick-Jump Bar shows 4 flagship landmarks unclipped (${JSON.stringify(deskChrome.firstFour)})`,
    )
    check(/Click anywhere to route.*Drag to pan.*Scroll to zoom/.test(deskChrome.hint), `compact interaction hint matches spec (${JSON.stringify(deskChrome.hint)})`)
    check(deskChrome.active2dBg === 'rgb(255, 85, 51)', `active 2D control button uses Golden Gate Vermilion #FF5533 (${deskChrome.active2dBg})`)

    // Dynamic DoorSmash filter chip: hidden off-shift, prepended first on-shift, removed on sign-off
    check(!open.pills.some((c) => c.cat === 'doorsmash'), 'DoorSmash chip is hidden when off-shift')
    await p.evaluate(() => window.__map.setShiftActive(true))
    const onShift = await cardState(p)
    check(onShift.pills[0]?.cat === 'doorsmash' && onShift.pills[0]?.text === 'DoorSmash',
      `DoorSmash chip prepends first when delivery shift is active (${JSON.stringify(onShift.pills.slice(0, 4))})`)
    await p.evaluate(() => window.__map.setShiftActive(false))
    const offShift = await cardState(p)
    check(!offShift.pills.some((c) => c.cat === 'doorsmash'), 'DoorSmash chip hides cleanly when shift ends')

    // Instant auto-routing on map click -> Top-Left stationary card with Route active & Vermilion FAST TRAVEL CTA
    await p.mouse.click(820, 340)
    await p.waitForTimeout(250)
    const routed = await cardState(p)
    check(!!routed.destination && routed.routeM > 0 && routed.shown, `one click immediately activates GPS route (${routed.destination?.name}, ${routed.routeM} m)`)
    check(/^Route active · .+ · \d+ min$/.test(routed.meta), `route status reads "Route active · <dist> · <eta>" (${JSON.stringify(routed.meta)})`)
    check(JSON.stringify(routed.buttons) === JSON.stringify(['×', 'FAST TRAVEL']), `desktop card buttons are × and FAST TRAVEL (${JSON.stringify(routed.buttons)})`)
    check(!/set (gps )?route/i.test(routed.words), 'zero "Set Route" double-confirm copy')
    check(routed.box[0] < 80 && routed.box[1] < 240, `desktop Selected Location Card sits top-left under chips (box=${JSON.stringify(routed.box)})`)
    check(!routed.grabVisible, 'desktop Selected Location Card hides mobile drag grabber')

    // Pulling down on desktop card moves nothing (stationary on desktop)
    const [dx, dy, dw] = routed.box
    await p.mouse.move(dx + dw / 2, dy + 12)
    await p.mouse.down()
    await p.mouse.move(dx + dw / 2, dy + 160, { steps: 6 })
    const deskHeld = await cardState(p)
    await p.mouse.up()
    await p.waitForTimeout(150)
    const deskAfter = await cardState(p)
    check(JSON.stringify(deskHeld.box) === JSON.stringify(routed.box) && JSON.stringify(deskAfter.box) === JSON.stringify(routed.box) && !!deskAfter.destination,
      'desktop Selected Location Card stays stationary when dragged')

    // Keyboard shortcuts: / focuses search, Esc closes search, Backspace clears route, Space fast-travels, B & M close map
    await p.keyboard.press('Slash')
    const searchFocused = await p.evaluate(() => document.activeElement?.matches('#world-map .wm-search-input'))
    check(searchFocused, 'pressing / focuses the map search input')
    await p.keyboard.press('Escape')
    const searchClosed = await p.evaluate(() => !window.__map.searchState.open && window.__map.open)
    check(searchClosed, 'pressing Escape while searching closes search without closing the map')
    await p.keyboard.press('Backspace')
    const afterBackspace = await cardState(p)
    check(!afterBackspace.destination && !afterBackspace.shown, 'pressing Backspace clears the active GPS route')

    await p.mouse.click(820, 340)
    await p.waitForTimeout(200)
    await p.keyboard.press('Space')
    await p.waitForTimeout(250)
    const afterSpace = await cardState(p)
    check(afterSpace.visits === 1 && !afterSpace.open && afterSpace.modalAttr === null,
      `pressing Space while routed triggers Fast Travel once (${afterSpace.visits}), closes map, and clears data-vx-modal-open`)

    // Reopen and verify B closes map, then reopen and verify M closes map
    await p.evaluate(() => window.__map.toggle(true))
    await p.waitForTimeout(150)
    await p.keyboard.press('KeyB')
    await p.waitForTimeout(220)
    check(!(await p.evaluate(() => window.__map.open)), 'pressing B closes World Map cleanly')
    await p.evaluate(() => window.__map.toggle(true))
    await p.waitForTimeout(150)
    await p.keyboard.press('KeyM')
    await p.waitForTimeout(220)
    check(!(await p.evaluate(() => window.__map.open)) && (await p.evaluate(() => document.documentElement.getAttribute('data-vx-modal-open'))) === null,
      'pressing M closes World Map cleanly and removes data-vx-modal-open')
    await p.keyboard.press('KeyM')
    await p.waitForTimeout(220)
    check(await p.evaluate(() => window.__map.open), 'pressing M on a closed map opens it, and it stays open')

    // One press of + is one zoom step (the target eases, so let it settle).
    const settledSpan = () => p.evaluate(async () => {
      for (let i = 0; i < 40; i++) { window.__map.frame(0.1); await new Promise((r) => setTimeout(r, 5)) }
      return window.__map.camera().span
    })
    await p.evaluate(() => window.__map.setDestination(140, 120, 'Pacific Auto Repair'))
    const spanBefore = await settledSpan()
    await p.keyboard.press('Equal')
    const zoomed = (await settledSpan()) / spanBefore
    check(Math.abs(zoomed - 0.78) < 0.03, `one press of + zooms one step (span x${zoomed.toFixed(3)})`)

    // Another destination never wears the last one's details. (A chip hands its category over with the place.)
    const sub = () => p.evaluate(() => document.querySelector('#world-map .wm-route-sub').textContent)
    await p.evaluate(() => document.querySelector('#world-map .wm-chip[data-name="Washington Square"]').click())
    const parkSub = await sub()
    await p.evaluate(() => window.__map.setDestination(-120, 90, 'Corner Spot'))
    const nextSub = await sub()
    check(/Public Park/.test(parkSub) && !/Public Park/.test(nextSub), `a new destination drops the park's details (${JSON.stringify(parkSub)} -> ${JSON.stringify(nextSub)})`)

    // A result picked from a kept list on a desk keeps its card and Fast Travel on screen.
    await p.evaluate(() => { window.__map.clearDestination(); window.__map.search('', { categoryId: 'landmarks' }) })
    await p.waitForTimeout(150)
    const deskSearchBtns = await p.evaluate(() => {
      const clearEl = document.querySelector('#world-map .wm-search-clear')
      const closeEl = document.querySelector('#world-map .wm-search-close')
      const visCount = [...document.querySelectorAll('#world-map .wm-search-clear, #world-map .wm-search-close')].filter((el) => el.checkVisibility()).length
      return {
        clearVis: Boolean(clearEl?.checkVisibility()),
        closeVis: Boolean(closeEl?.checkVisibility()),
        visCount,
      }
    })
    check(deskSearchBtns.visCount === 1 && !(deskSearchBtns.clearVis && deskSearchBtns.closeVis),
      `desktop active search shows exactly one × clear button, never both clear & close (${JSON.stringify(deskSearchBtns)})`)
    const rows = p.locator('#world-map .wm-search-body .wm-row')
    if (await rows.count()) {
      await rows.first().click()
      await p.waitForTimeout(250)
      const picked = await cardState(p)
      check(picked.shown && picked.buttons.includes('FAST TRAVEL') && picked.box[1] + picked.box[3] <= 720,
        `a result picked from the list shows FAST TRAVEL on screen (shown=${picked.shown}, box=${JSON.stringify(picked.box)})`)
    } else check(false, 'the landmarks list has a result to pick')
    // Clicking the single × clear button clears the active category and closes the search dropdown cleanly.
    await p.locator('#world-map .wm-search-clear').click()
    await p.waitForTimeout(150)
    const afterSingleClear = await p.evaluate(() => ({
      open: window.__map.searchState.open,
      val: document.querySelector('#world-map .wm-search-input').value,
      bodyVis: document.querySelector('#world-map .wm-search-body').checkVisibility(),
    }))
    check(!afterSingleClear.open && afterSingleClear.val === '' && !afterSingleClear.bodyVis,
      `single × button clears active category and closes dropdown cleanly (${JSON.stringify(afterSingleClear)})`)

    await p.context().close()
  }

  // ── 2. Mobile Portrait (390 x 844) ──
  console.log('\nmobile portrait 390 x 844')
  {
    const p = await openPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await p.evaluate(() => window.__map.toggle(true))
    await p.waitForTimeout(250)

    const mobOpen = await p.evaluate(() => ({
      barCloseVis: document.querySelector('#world-map .wm-bar-close').checkVisibility(),
      deskCloseVis: document.querySelector('#world-map .wm-close-wrap').checkVisibility(),
      dockVis: document.querySelector('#world-map .wm-dock').checkVisibility(),
      qjPillVis: document.querySelector('#world-map .wm-qj-pill').checkVisibility(),
      qjPillText: document.querySelector('#world-map .wm-qj-pill').textContent.trim(),
      toolsTop: Math.round(document.querySelector('#world-map .wm-tools').getBoundingClientRect().top),
      chipsBottom: Math.round(document.querySelector('#world-map .wm-cat-strip').getBoundingClientRect().bottom),
    }))
    check(mobOpen.barCloseVis && !mobOpen.deskCloseVis && !mobOpen.dockVis,
      `portrait mobile uses unified top search bar with integrated Close and hides desktop dock/close`)
    check(mobOpen.toolsTop >= mobOpen.chipsBottom,
      `right-edge control capsule sits cleanly below filter chips (toolsTop=${mobOpen.toolsTop}, chipsBottom=${mobOpen.chipsBottom})`)
    check(mobOpen.qjPillVis && /Quick Jump/i.test(mobOpen.qjPillText),
      `dismissed state shows subtle Quick Jump pill (${JSON.stringify(mobOpen.qjPillText)})`)

    // Tap Quick Jump pill -> opens ~52% half-sheet with live tabular landmark distances
    await p.click('#world-map .wm-qj-pill')
    await p.waitForTimeout(260)
    const fromPill = await cardState(p)
    check(fromPill.shown && fromPill.sheet === 'half' && fromPill.qjRows.length >= 4 && fromPill.qjRows.every((r) => /^\d+(\.\d)? (ft|mi)$/.test(r.dist)),
      `tapping Quick Jump opens half-sheet with ${fromPill.qjRows.length} landmarks and live tabular distances`)

    // Tap map / select Garage destination -> opens Compact Peek with Route active & FAST TRAVEL CTA
    await p.evaluate(() => { window.__map.setDestination(140, 120, 'Pacific Auto Repair') })
    await p.waitForTimeout(250)
    const peek = await cardState(p)
    check(peek.shown && peek.sheet === 'peek' && peek.grabVisible && peek.tags.length === 0,
      `selecting destination opens Compact Peek sheet (sheet=${peek.sheet}, grab=${peek.grabVisible})`)
    check(/^Route active · .+ · \d+ min$/.test(peek.meta) && JSON.stringify(peek.buttons) === JSON.stringify(['×', 'FAST TRAVEL']),
      `mobile peek shows Route active and direct FAST TRAVEL CTA (${peek.meta}, ${JSON.stringify(peek.buttons)})`)

    // 2-phase drag upward on grabber -> tracks 1:1 and snaps to ~52% Half-Sheet revealing Garage service tags & QUICK JUMP
    const grabBox = await p.locator('#world-map .wm-sheet-grab').boundingBox()
    await p.mouse.move(grabBox.x + grabBox.width / 2, grabBox.y + grabBox.height / 2)
    await p.mouse.down()
    await p.mouse.move(grabBox.x + grabBox.width / 2, grabBox.y + grabBox.height / 2 - 90, { steps: 6 })
    const midDragTransform = await p.evaluate(() => document.querySelector('#world-map .wm-route-card').style.transform)
    await p.mouse.up()
    await p.waitForTimeout(260)
    const half = await cardState(p)
    const tracked = Number(/translate3d\(0(?:px)?, (-?[\d.]+)px/.exec(midDragTransform)?.[1])
    check(Math.abs(tracked + 90) <= 2, `phase-1 upward drag tracks pointer 1:1 (${midDragTransform})`)
    check(half.sheet === 'half' && JSON.stringify(half.tags) === JSON.stringify(['Free Respray', 'Clear Wanted Heat']) && half.qjRows.length >= 4,
      `phase-2 release snaps to ~52% half-sheet revealing service tags (${JSON.stringify(half.tags)}) and QUICK JUMP list`)

    // 2-phase drag gently downward from half -> pause at peek height and release -> snaps back to peek
    const halfGrab = await p.locator('#world-map .wm-sheet-grab').boundingBox()
    await p.mouse.move(halfGrab.x + halfGrab.width / 2, halfGrab.y + halfGrab.height / 2)
    await p.mouse.down()
    await p.mouse.move(halfGrab.x + halfGrab.width / 2, halfGrab.y + halfGrab.height / 2 + 70, { steps: 6 })
    await p.waitForTimeout(100)
    await p.mouse.up()
    await p.waitForTimeout(260)
    const backToPeek = await cardState(p)
    check(backToPeek.sheet === 'peek' && !!backToPeek.destination, `moderate pull down from half-sheet returns to peek (${backToPeek.sheet})`)

    // A drag the browser cancels (a call, an edge swipe) changes nothing, however far it had gone.
    const cancelGrab = await p.locator('#world-map .wm-sheet-grab').boundingBox()
    await p.mouse.move(cancelGrab.x + cancelGrab.width / 2, cancelGrab.y + cancelGrab.height / 2)
    await p.mouse.down()
    await p.mouse.move(cancelGrab.x + cancelGrab.width / 2, cancelGrab.y + cancelGrab.height / 2 + 80, { steps: 6 })
    await p.evaluate(() => document.querySelector('#world-map .wm-sheet-grab').dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true, clientY: 9999 })))
    await p.mouse.up()
    await p.waitForTimeout(260)
    const cancelled = await cardState(p)
    check(!!cancelled.destination && cancelled.sheet === 'peek', `a cancelled pull-down keeps the route (sheet=${cancelled.sheet}, destination=${cancelled.destination?.name})`)

    // 2-phase drag downward from peek -> dismisses sheet AND clears selection back to open map + Quick Jump pill
    const peekGrab = await p.locator('#world-map .wm-sheet-grab').boundingBox()
    await p.mouse.move(peekGrab.x + peekGrab.width / 2, peekGrab.y + peekGrab.height / 2)
    await p.mouse.down()
    await p.mouse.move(peekGrab.x + peekGrab.width / 2, peekGrab.y + peekGrab.height / 2 + 95, { steps: 6 })
    await p.mouse.up()
    await p.waitForTimeout(260)
    const dismissed = await cardState(p)
    check(dismissed.sheet === 'dismissed' && !dismissed.destination && !dismissed.shown && dismissed.qjPillShown,
      'pulling down from peek collapses sheet, clears route, and restores Quick Jump pill')

    // Keyboard-aware mobile search: focusing input + visualViewport shrink hides bottom sheet & right control capsule
    await p.evaluate(() => window.__map.setDestination(140, 120, 'Pacific Auto Repair'))
    await p.waitForTimeout(150)
    await p.focus('#world-map .wm-search-input')
    await p.evaluate(() => window.__setVisualViewportHeight(390))
    await p.waitForTimeout(150)
    const kbdState = await cardState(p)
    check(kbdState.kbdOpen && !kbdState.shown && !kbdState.toolsShown && !kbdState.qjPillShown,
      `shrunk visualViewport hides bottom sheet & map controls cleanly during mobile search (kbd=${kbdState.kbdOpen}, sheet=${kbdState.shown}, tools=${kbdState.toolsShown})`)

    // Restore visualViewport & blur search -> controls return cleanly
    await p.evaluate(() => {
      document.querySelector('#world-map .wm-search-input').blur()
      window.__setVisualViewportHeight(844)
    })
    await p.waitForTimeout(150)
    const afterKbd = await cardState(p)
    check(!afterKbd.kbdOpen && afterKbd.toolsShown, 'restoring visualViewport brings back map control capsule cleanly')

    // Regression 1 & 3 (mobile portrait): tapping Garages chip -> single × button alongside Close; tapping result clears .search-open and shows FAST TRAVEL
    await p.evaluate(() => window.__map.clearDestination())
    await p.waitForTimeout(150)
    await p.locator('#world-map .wm-cat-pill[data-cat="garages"]').click()
    await p.waitForTimeout(200)
    const mobSearchBtns = await p.evaluate(() => {
      const clearEl = document.querySelector('#world-map .wm-search-clear')
      const closeEl = document.querySelector('#world-map .wm-search-close')
      const visCount = [...document.querySelectorAll('#world-map .wm-search-clear, #world-map .wm-search-close')].filter((el) => el.checkVisibility()).length
      return {
        clearVis: Boolean(clearEl?.checkVisibility()),
        closeVis: Boolean(closeEl?.checkVisibility()),
        barCloseVis: Boolean(document.querySelector('#world-map .wm-bar-close')?.checkVisibility()),
        visCount,
      }
    })
    check(mobSearchBtns.visCount === 1 && !(mobSearchBtns.clearVis && mobSearchBtns.closeVis) && mobSearchBtns.barCloseVis,
      `mobile portrait active category search shows exactly one × button plus Close (${JSON.stringify(mobSearchBtns)})`)
    await p.locator('#world-map .wm-search-body .wm-row', { hasText: 'Pacific Auto Repair' }).first().click()
    await p.waitForTimeout(220)
    const mobPicked = await p.evaluate(() => {
      const wm = document.querySelector('#world-map')
      const card = document.querySelector('#world-map .wm-route-card')
      const visit = document.querySelector('#world-map .wm-visit')
      const cr = card.getBoundingClientRect()
      const vr = visit.getBoundingClientRect()
      return {
        searchOpenClass: wm.classList.contains('search-open'),
        searchOpen: window.__map.searchState.open,
        sheet: card.dataset.sheet,
        cardVis: card.checkVisibility(),
        cardW: Math.round(cr.width),
        cardH: Math.round(cr.height),
        visitVis: visit.checkVisibility(),
        visitW: Math.round(vr.width),
        visitH: Math.round(vr.height),
        dest: window.__map.destination?.name ?? '',
      }
    })
    check(
      !mobPicked.searchOpenClass && !mobPicked.searchOpen && mobPicked.cardVis && mobPicked.sheet === 'peek' &&
      mobPicked.visitVis && mobPicked.visitW > 0 && mobPicked.visitH > 0 && mobPicked.dest === 'Pacific Auto Repair',
      `mobile portrait picking a category result clears .search-open and shows peek sheet + FAST TRAVEL (${JSON.stringify(mobPicked)})`,
    )

    // Regression 4 (mobile portrait 390x844 with 59px iPhone top safe area): zero overlap between .wm-tools and sheet="half"
    // Ensure search is closed before testing the half-sheet layout independently of Regression 1.
    if (mobPicked.searchOpenClass) {
      await p.keyboard.press('Escape')
      await p.waitForTimeout(150)
    }
    const cdpP = await p.context().newCDPSession(p)
    await cdpP.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } })
    await p.evaluate(() => window.__map.setSheetState('half'))
    await p.waitForTimeout(260)
    const safeHalf = await p.evaluate(() => {
      const tools = document.querySelector('#world-map .wm-tools')
      const card = document.querySelector('#world-map .wm-route-card')
      const tr = tools.getBoundingClientRect()
      const cr = card.getBoundingClientRect()
      const toolsVis = tools.checkVisibility()
      const cardVis = card.checkVisibility()
      const overlaps = toolsVis && cardVis && tr.width > 0 && tr.height > 0 && cr.width > 0 && cr.height > 0 &&
        tr.left < cr.right && tr.right > cr.left && tr.top < cr.bottom && tr.bottom > cr.top
      const clearance = toolsVis && cardVis ? Math.round((cr.top - tr.bottom) * 10) / 10 : null
      return {
        toolsVis,
        cardVis,
        sheet: card.dataset.sheet,
        toolsTop: Math.round(tr.top * 10) / 10,
        toolsBottom: Math.round(tr.bottom * 10) / 10,
        cardTop: Math.round(cr.top * 10) / 10,
        overlaps,
        clearance,
      }
    })
    check(safeHalf.cardVis && !safeHalf.overlaps && (!safeHalf.toolsVis || (safeHalf.clearance ?? 0) >= 8),
      `portrait 390x844 with 59px top safe area has zero overlap between .wm-tools and half-sheet (${JSON.stringify(safeHalf)})`)
    await p.evaluate(() => window.__map.setSheetState('peek'))
    await p.waitForTimeout(200)
    const safePeek = await cardState(p)
    check(safePeek.toolsShown && safePeek.sheet === 'peek', 'returning from half-sheet to peek restores .wm-tools cleanly')

    await p.context().close()
  }

  // ── 3. Mobile Landscape (844 x 390) ──
  console.log('\nmobile landscape 844 x 390')
  {
    const p = await openPage({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })
    await p.evaluate(() => window.__map.toggle(true))
    await p.waitForTimeout(250)
    await p.mouse.click(480, 220)
    await p.waitForTimeout(250)
    const land = await p.evaluate(() => {
      const tools = document.querySelector('#world-map .wm-tools').getBoundingClientRect()
      const chips = document.querySelector('#world-map .wm-cat-strip').getBoundingClientRect()
      const card = document.querySelector('#world-map .wm-route-card').getBoundingClientRect()
      return {
        barCloseVis: document.querySelector('#world-map .wm-bar-close').checkVisibility(),
        toolsTop: Math.round(tools.top),
        toolsBottom: Math.round(tools.bottom),
        chipsBottom: Math.round(chips.bottom),
        cardVisible: document.querySelector('#world-map .wm-route-card').checkVisibility(),
        cardRight: Math.round(card.right),
        toolsLeft: Math.round(tools.left),
        dest: !!window.__map.destination,
      }
    })
    check(land.barCloseVis && land.dest && land.cardVisible, 'landscape mobile shows unified Close bar and instant routed peek sheet')
    check(land.toolsTop >= land.chipsBottom && land.toolsBottom <= 390 && land.cardRight < land.toolsLeft,
      `landscape right-edge capsule fits inside 390 px height without overlapping chips or sheet (${JSON.stringify(land)})`)

    // Regression 2 (landscape 844x390): "Search here" pill must not overlap search drawer when .search-open is active
    await p.evaluate(() => window.__map.clearDestination())
    await p.waitForTimeout(150)
    await p.locator('#world-map .wm-cat-pill[data-cat="garages"]').click()
    await p.waitForTimeout(200)
    // Pan map far away during active category search to trigger "Search here" logic.
    await p.keyboard.down('KeyD')
    await p.evaluate(async () => {
      for (let i = 0; i < 40; i++) { window.__map.frame(0.1); await new Promise((r) => setTimeout(r, 5)) }
    })
    await p.keyboard.up('KeyD')
    await p.waitForTimeout(100)
    const landSearchHere = await p.evaluate(() => {
      const btn = document.querySelector('#world-map .wm-search-here')
      const drawer = document.querySelector('#world-map .wm-search')
      const br = btn.getBoundingClientRect()
      const dr = drawer.getBoundingClientRect()
      const vis = btn.checkVisibility()
      const overlaps = vis && br.width > 0 && br.height > 0 &&
        br.left < dr.right && br.right > dr.left && br.top < dr.bottom && br.bottom > dr.top
      return {
        vis,
        overlaps,
        btn: [Math.round(br.left), Math.round(br.top), Math.round(br.right), Math.round(br.bottom)],
        drawer: [Math.round(dr.left), Math.round(dr.top), Math.round(dr.right), Math.round(dr.bottom)],
      }
    })
    check(!landSearchHere.overlaps,
      `landscape 844x390 "Search here" pill does not overlap search drawer while .search-open (${JSON.stringify(landSearchHere)})`)

    // Regression 1 (landscape 844x390): picking a category result clears .search-open and shows peek sheet + FAST TRAVEL
    await p.locator('#world-map .wm-search-body .wm-row', { hasText: 'Pacific Auto Repair' }).first().click()
    await p.waitForTimeout(220)
    const landPicked = await p.evaluate(() => {
      const wm = document.querySelector('#world-map')
      const card = document.querySelector('#world-map .wm-route-card')
      const visit = document.querySelector('#world-map .wm-visit')
      const vr = visit.getBoundingClientRect()
      return {
        searchOpenClass: wm.classList.contains('search-open'),
        searchOpen: window.__map.searchState.open,
        sheet: card.dataset.sheet,
        cardVis: card.checkVisibility(),
        visitVis: visit.checkVisibility(),
        visitW: Math.round(vr.width),
        visitH: Math.round(vr.height),
        dest: window.__map.destination?.name ?? '',
      }
    })
    check(
      !landPicked.searchOpenClass && !landPicked.searchOpen && landPicked.cardVis && landPicked.sheet === 'peek' &&
      landPicked.visitVis && landPicked.visitW > 0 && landPicked.visitH > 0 && landPicked.dest === 'Pacific Auto Repair',
      `landscape 844x390 picking a category result clears .search-open and shows peek sheet + FAST TRAVEL (${JSON.stringify(landPicked)})`,
    )

    await p.context().close()
  }

  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.slice(0, 3).join(' | ')}` : ''}`)
} catch (e) {
  check(false, e.message)
} finally {
  await browser.close()
  server.close?.()
  server.stop?.()
}
console.log(failures.length ? `\nmap-card: ${failures.length} failed` : '\nmap-card: ok')
process.exit(failures.length ? 1 : 0)
