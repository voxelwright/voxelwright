// The quick radio's deck (#1383) under real events in headless Chrome: the page's own input() and wiring over a
// stand-in radio and a plain backdrop, with no GPU and no sound. `--shots dir` saves the deck at the three sizes of
// the private references (desktop, phone upright, phone lying down). It does not check the deck beside the real HUD.
//
//   node test/quick-radio-ui.mjs [--shots dir]
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { arg, serve } from './kit.mjs'

const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html, body { margin: 0; height: 100%; background: linear-gradient(#8fc3ee, #d9e6ef 45%, #6b6f73 46%, #4b4f54); overflow: hidden; }
canvas { position: fixed; inset: 0; width: 100%; height: 100%; opacity: 0; } #key { position: fixed; right: 12px; bottom: 12px; width: 64px; height: 64px; }
.hud { position: fixed; background: rgb(20 24 28 / 0.7); border-radius: 10px; }</style></head>
<body><canvas></canvas><button id="key">Radio</button>
<script type="module">
  import { input } from '/page/input.ts'
  import { installQuickRadio, quickRadio } from '/page/quick-radio.ts'
  import { STATIONS } from '/page/sound/radio.ts'
  const log = window.__log = []
  let state = {
    provider: 'fm', station: STATIONS[1], lastStation: STATIONS[1], stations: STATIONS, active: true, playlist: null, track: null,
    enabled: { youtube: true }, providers: { youtube: { playlists: [] } },
  }
  const subs = new Set()
  const set = (patch) => { state = { ...state, ...patch }; for (const fn of subs) fn(state) }
  const radio = {
    get state() { return state },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn) },
    tune(id) { log.push('tune:' + id); set({ provider: 'fm', station: STATIONS.find((s) => s.id === id), active: true }) },
    async selectPlaylist(p) { log.push('playlist:' + p.id); set({ provider: 'youtube', playlist: p, active: true }) },
    async togglePlay() { log.push('power'); set({ active: !state.active }) },
    cycle() {},
  }
  const controls = window.__controls = input(document.querySelector('canvas'))
  installQuickRadio({ controls, radio: () => radio, wake: async () => radio })
  const foot = (code, e) => {
    if (code === 'KeyN') return quickRadio.key(code, e)
    if (code === 'Period') return quickRadio.step(1)
    if (code === 'Comma') return quickRadio.step(-1)
  }
  controls.push({ name: 'moving', key: foot, wheel: () => { log.push('fly-speed') } })
  controls.always('ArrowUp', () => { log.push('phone'); return true })
  controls.onPointerEscape(() => log.push('settings'))
  // Stand-ins for the HUD the deck must keep clear of, boxed as refs 62 and 63 lay them out. Ids and classes are the game's.
  window.__hud = (portrait) => {
    const box = (html, [x, y, w, h]) => {
      const t = document.createElement('template'); t.innerHTML = html
      const n = t.content.firstElementChild
      const target = n.querySelector('.dh-dial') ?? n
      target.classList.add('hud'); target.style.cssText += ';left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px'
      document.body.append(n)
    }
    box('<div id="minimap"></div>', portrait ? [14, 20, 126, 70] : [20, 18, 130, 74])
    box('<div data-panel="drive-hud"><div class="dh-dial"></div></div>', portrait ? [152, 18, 86, 86] : [162, 16, 84, 84])
    box('<div class="drive-util"></div>', portrait ? [246, 60, 132, 30] : [556, 18, 272, 44])
    if (portrait) box('<div id="where"></div>', [14, 140, 126, 18])
  }
  window.__drive = () => controls.push({ name: 'mounted', solid: true, key: (code, e) => (code === 'KeyQ' ? quickRadio.key(code, e) : false) })
  // The car HUD's key already acts as soon as it is touched (living.ts button()): the binding has to come before that.
  document.querySelector('#key').addEventListener('pointerdown', () => log.push('old-press'))
  quickRadio.bind(document.querySelector('#key'))
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
const open = async (options) => {
  const ctx = await browser.newContext(options)
  await ctx.route('**/*', (route) => (route.request().url().startsWith(server.url) ? route.continue() : route.abort()))
  // The checks' file server names no CSS type, and a browser drops a sheet without one.
  await ctx.route('**/kit/voxelmorphism.css', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: readFileSync(new URL('../kit/voxelmorphism.css', import.meta.url), 'utf8') }))
  await ctx.route('**/__quick-radio__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.goto(`${server.url}/__quick-radio__`)
  await p.waitForFunction(() => window.__ready === true)
  return p
}
const log = (p) => p.evaluate(() => window.__log.splice(0).join())
const shown = (p) => p.evaluate(() => !!document.querySelector('.qr') && !document.querySelector('.qr').hidden)
const up = (p) => p.waitForSelector('.qr:not([hidden])')
const title = (p) => p.textContent('.qr-title')
const wait = (p, ms) => p.waitForTimeout(ms)

try {
  const p = await open({ viewport: { width: 1280, height: 720 } })

  // ── The pointer: held, it comes out to aim with, opens no menu, and goes back ──
  await p.mouse.click(100, 600)
  await p.waitForFunction(() => !!document.pointerLockElement)
  await log(p)
  await p.keyboard.down('KeyW')
  await p.keyboard.down('KeyN'); await up(p); await wait(p, 150)
  check(await p.evaluate(() => !document.pointerLockElement && window.__controls.held('KeyW')) && !(await log(p)).includes('settings'), 'holding N frees the pointer, opens no Settings and keeps W held')
  await p.keyboard.up('KeyN'); await wait(p, 200)
  check(await p.evaluate(() => !!document.pointerLockElement), 'letting go takes the pointer back')
  await p.keyboard.up('KeyW')
  await p.evaluate(() => document.exitPointerLock()); await wait(p, 150); await log(p)

  // A stowed phone keeps its docked radio dialog open but inert: that must not deaden the key.
  await p.evaluate(() => { const d = document.createElement('div'); d.id = 'stowed'; d.inert = true; d.innerHTML = '<dialog open>docked</dialog>'; document.body.append(d) })
  await p.keyboard.press('KeyN'); await wait(p, 100)
  check(await log(p) === 'power', 'a dialog left open inside a stowed (inert) phone does not block the radio key')
  await p.evaluate(() => document.querySelector('#stowed').remove())
  await p.keyboard.press('KeyN'); await wait(p, 100); await log(p)

  await p.keyboard.press('KeyN'); await wait(p, 100)
  check(await log(p) === 'power' && !(await shown(p)), 'tapping N toggles power and shows no deck')
  await p.keyboard.press('KeyN'); await wait(p, 100); await log(p)

  await p.keyboard.down('KeyW')
  await p.keyboard.down('KeyN'); await up(p)
  check(await p.evaluate(() => window.__controls.held('KeyW') && window.__controls.live('moving')), 'holding N opens the deck while the held W still walks')
  const legends = await p.$$eval('.qr kbd', (k) => k.map((x) => x.textContent).join(' '))
  check(legends === '↑ ↓ , . N', `etched legends on foot are the real keys (${legends})`)
  check(await p.textContent('.qr-sub') === 'SF Night Synth · Outrun', `the readout's second line is the station's own, from the catalog ("${await p.textContent('.qr-sub')}")`)
  const bare = await p.$$eval('[data-qr="fm"], [data-qr="youtube"], [data-qr="power"], [data-qr="prev"], [data-qr="next"]', (ks) => ks.filter((k) => getComputedStyle(k).backgroundImage === 'none').map((k) => k.dataset.qr))
  check(bare.length === 0, `every switch has its keycap (bare: ${bare.join() || 'none'})`)
  if (shots) await p.screenshot({ path: join(shots, 'desktop-foot.png') })
  await p.mouse.wheel(0, 100); await wait(p, 100)
  check(/twin peaks/i.test(await title(p)) && await log(p) === '', 'the wheel scrubs the highlight, not the fly speed, and tunes nothing yet')
  await p.keyboard.press('Period'); await wait(p, 50)
  check(/fillmore/i.test(await title(p)), '. scrubs with the deck up')
  await p.keyboard.press('ArrowDown'); await wait(p, 50)
  check(await p.getAttribute('[data-qr="youtube"]', 'aria-pressed') === 'true', '↓ picks YouTube')
  await p.keyboard.press('ArrowUp'); await wait(p, 50)
  check(await p.getAttribute('[data-qr="fm"]', 'aria-pressed') === 'true' && await log(p) === '' && !(await p.evaluate(() => window.__controls.held('ArrowUp'))), '↑ picks FM, opens no phone and is not left held')
  await p.click('[data-qr="tile1"]'); await wait(p, 50)
  check(await log(p) === 'tune:twinpeaks' && await shown(p), 'a mouse click on a tile tunes at once')
  await p.click('[data-qr="power"]'); await wait(p, 50)
  check(await log(p) === 'power' && await p.getAttribute('.qr', 'data-on') === null && (await p.textContent('.qr-power span')) === 'RADIO', '⏻ RADIO powers off: groove dark, label unchanged')
  await p.click('[data-qr="power"]'); await wait(p, 50); await log(p)
  const groove = await p.$eval('.qr-groove', (n) => getComputedStyle(n).backgroundColor)
  check(groove === 'rgb(46, 229, 120)', `on, the groove is Signal Emerald (${groove})`)
  check(await p.evaluate(() => window.__controls.held('KeyW')), 'W is still held after the clicks')
  await p.keyboard.up('KeyN'); await wait(p, 50)
  check(!(await shown(p)) && await log(p) === '' && await p.evaluate(() => window.__controls.held('KeyW') && window.__controls.top === 'moving'), 'releasing N closes it and leaves no mode behind')
  await p.keyboard.up('KeyW')

  await p.keyboard.press('Period'); await wait(p, 50)
  await p.keyboard.press('Comma'); await wait(p, 50)
  check(await log(p) === 'tune:fillmore,tune:twinpeaks', ', and . step stations with the deck closed')

  await p.keyboard.down('KeyN'); await up(p); await p.keyboard.press('Period'); await p.keyboard.press('Escape'); await wait(p, 100)
  check(!(await shown(p)) && await log(p) === '', 'Escape closes it without tuning')
  await p.keyboard.up('KeyN')
  await p.keyboard.down('KeyN'); await up(p); await p.keyboard.press('Period')
  await p.evaluate(() => window.dispatchEvent(new Event('blur'))); await wait(p, 100)
  await p.keyboard.up('KeyN')
  check(!(await shown(p)) && await log(p) === '', 'leaving the window closes it without tuning')
  await p.keyboard.down('KeyN'); await up(p)
  await p.evaluate(() => { const d = document.createElement('dialog'); d.id = 'menu'; d.textContent = 'menu'; document.body.append(d); d.showModal() }); await wait(p, 200)
  check(!(await shown(p)), 'a dialog opening over play closes it')
  await p.keyboard.up('KeyN')
  await p.evaluate(() => document.querySelector('#menu').remove()); await log(p)

  await p.keyboard.down('KeyN'); await up(p)
  await p.evaluate(() => { window.__leave = window.__drive() }); await wait(p, 200)
  check(!(await shown(p)), 'getting into a car mid-hold closes it')
  await p.keyboard.up('KeyN'); await log(p)
  await p.keyboard.down('KeyQ'); await up(p)
  check((await p.textContent('.qr-power kbd')) === 'Q', 'in a car the power legend is Q')
  if (shots) await p.screenshot({ path: join(shots, 'desktop-drive.png') })
  await p.keyboard.up('KeyQ'); await wait(p, 50)
  await p.keyboard.press('KeyQ'); await wait(p, 100)
  check(await log(p) === 'power', 'tapping Q in a car toggles power')

  // ── The theme: a saved hardware build restyles the deck ──
  const stock = await p.$eval('.qr', (n) => getComputedStyle(n).backgroundColor)
  check(/0\.84\)$/.test(stock), `the stock deck is 84% smoked (${stock})`)
  await p.evaluate(() => localStorage.setItem('vw.hwBuild', JSON.stringify({ enclosure: 'purple-poly', lightingColor: '#4BE8FF' })))
  await p.keyboard.down('KeyQ'); await up(p)
  const themed = await p.$eval('.qr', (n) => ({ enclosure: n.dataset.vxEnclosure, led: getComputedStyle(n).getPropertyValue('--qr-led').trim() }))
  check(themed.enclosure === 'purple-poly' && /4be8ff/i.test(themed.led), `a saved build applies at the next open (${themed.enclosure}, LED ${themed.led})`)
  await p.keyboard.up('KeyQ')
  const faces = []
  // The contrast a person sees between a key legend and its keycap, from the pixels (lightest against darkest).
  const contrast = async (selector) => {
    const png = (await p.locator(selector).first().screenshot()).toString('base64')
    return p.evaluate(async (data) => {
      const img = new Image()
      img.src = `data:image/png;base64,${data}`
      await img.decode()
      const g = new OffscreenCanvas(img.width, img.height).getContext('2d')
      g.drawImage(img, 0, 0)
      const d = g.getImageData(0, 0, img.width, img.height).data
      const linear = (v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4)
      const lum = []
      for (let i = 0; i < d.length; i += 4) lum.push(0.2126 * linear(d[i]) + 0.7152 * linear(d[i + 1]) + 0.0722 * linear(d[i + 2]))
      return (Math.max(...lum) + 0.05) / (Math.min(...lum) + 0.05)
    }, png)
  }
  const faint = []
  for (const enclosure of ['graphite-walnut', 'smoke-poly', 'walnut-bronze', 'forged-carbon', 'glazed-ceramic', 'jade-poly', 'purple-poly']) {
    await p.evaluate((e) => localStorage.setItem('vw.hwBuild', JSON.stringify({ enclosure: e })), enclosure)
    await p.keyboard.down('KeyQ'); await up(p)
    await p.waitForFunction(() => getComputedStyle(document.querySelector('.qr')).getPropertyValue('--vx-craft-plate').trim() !== '')
    faces.push(await p.$eval('.qr', (n) => { const s = getComputedStyle(n); return s.backgroundImage + s.backgroundColor }))
    if (shots) await p.screenshot({ path: join(shots, `theme-${enclosure}.png`), clip: { x: 330, y: 50, width: 620, height: 260 } })
    for (const selector of ['.qr-bank kbd', '.qr-power kbd']) {
      const ratio = await contrast(selector)
      if (ratio < 3) faint.push(`${enclosure} ${selector} ${ratio.toFixed(1)}:1`)
    }
    await p.keyboard.up('KeyQ'); await wait(p, 50)
  }
  check(!faint.length, `the key legends read at 3:1 or better on all seven builds${faint.length ? ` (${faint.join(', ')})` : ''}`)
  // Obsidian & Walnut and Walnut & Bronze share nothing but wood: all seven plates differ.
  check(new Set(faces).size === 7, `each of the seven builds gives the deck its own face, from the kit's stylesheet (${new Set(faces).size} distinct)`)

  // ── Touch, upright and lying down ──
  for (const [name, width, height] of [['portrait', 390, 844], ['landscape', 844, 390]]) {
    const m = await open({ viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 })
    await m.evaluate((portrait) => window.__hud(portrait), name === 'portrait')
    await m.tap('#key'); await wait(m, 150)
    check(await log(m) === 'power' && !(await shown(m)), `${name}: tapping the Radio key toggles power once`)
    const cdp = await m.context().newCDPSession(m)
    const key = await m.locator('#key').boundingBox()
    const at = (x, y) => [{ x, y, id: 1 }]
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(key.x + 32, key.y + 32) })
    await up(m)
    check(await m.getAttribute('#key', 'data-radio-held') === '', `${name}: a held key opens the deck and is marked held`)
    const box = await m.locator('.qr').boundingBox()
    check(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height < height * 0.75, `${name}: the deck is inside the screen, in its upper part (${[box.x, box.y, box.width, box.height].map(Math.round)})`)
    const hits = await m.evaluate(() => {
      const d = document.querySelector('.qr').getBoundingClientRect()
      return [...document.querySelectorAll('.hud')].filter((n) => { const r = n.getBoundingClientRect(); return r.left < d.right && r.right > d.left && r.top < d.bottom && r.bottom > d.top }).map((n) => n.id || n.className)
    })
    check(hits.length === 0, `${name}: the deck covers none of the map, dial or top keys (${hits.join() || 'none'})`)
    const clipped = await m.$$eval('.qr-tile', (tiles) => tiles.flatMap((t) => {
      const r = t.getBoundingClientRect()
      return [...t.querySelectorAll('b, span')].filter((n) => { const q = n.getBoundingClientRect(); return q.left < r.left - 0.5 || q.right > r.right + 0.5 || n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1 }).map((n) => n.textContent)
    }))
    check(clipped.length === 0, `${name}: every station's frequency and name is whole on its tile (clipped: ${clipped.join() || 'none'})`)
    const small = await m.$$eval('.qr button', (bs) => bs.filter((b) => b.checkVisibility()).map((b) => b.getBoundingClientRect()).filter((r) => r.width < 44 || r.height < 44).length)
    check(small === 0, `${name}: every key on the deck is at least 44 px (${small} smaller)`)
    check(await m.$$eval('.qr kbd, .qr-step', (n) => n.every((x) => !x.checkVisibility())) && await m.locator('[data-qr="youtube"] .short').isVisible(), `${name}: no key legends or steppers, YT for YouTube`)
    if (shots) await m.screenshot({ path: join(shots, `${name}.png`) })
    const tile = await m.locator('[data-qr="tile1"]').boundingBox()
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(tile.x + tile.width / 2, tile.y + tile.height / 2) })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await wait(m, 150)
    check(await log(m) === 'tune:twinpeaks' && !(await shown(m)) && await m.getAttribute('#key', 'data-radio-held') === null, `${name}: letting go over a tile locks it and closes`)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(key.x + 32, key.y + 32) })
    await up(m)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await wait(m, 150)
    check(!(await shown(m)) && await log(m) === '', `${name}: a cancelled touch closes it and changes nothing`)
    await m.context().close()
  }
  check(errors.length === 0, `no page errors (${errors.join(' | ')})`)
} finally {
  await browser.close()
  server.close?.()
}

if (failures.length) { console.error(`\nquick-radio-ui: ${failures.length} failed`); process.exit(1) }
console.log('\nquick-radio-ui: all passed')
process.exit(0)
