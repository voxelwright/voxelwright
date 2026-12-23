// The character chooser in Settings (#2447, page/face-chooser.ts, page/realm-ui/): the real panel in a browser with no
// GPU and no world, at a desk's size and a phone's.
//   - it is in Comfort, shows what is worn, and fetches no portrait before that tab is up;
//   - a press, a tap and the arrows step it; each step is worn at once (player-look.ts `mySkin`), told once to whoever
//     listens, and kept for the next visit; what another picker chose shows here;
//   - every body's portrait comes, and every name fits its place, in each of the seven finishes;
//   - by touch its keys are 44 px, the glass has a ring in focus, and a page whose player has no body has no chooser.
//
//   node test/face-settings.mjs [--shots <dir>]
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { arg, here, loadPlaywright, serve } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })

const HARNESS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html, body { margin: 0; height: 100%; background: linear-gradient(#87a9c8, #c9b79c 70%, #6f6a60); }</style></head>
<body><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas><script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  import * as look from '/page/player-look.ts'
  import { save } from '/page/save.ts'
  import { wearFinish } from '/page/settings-console.ts'
  const told = []
  look.onSkin((s) => told.push(s))
  const ui = realmControls({ march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 }, controls: input(document.getElementById('c'), { phone: matchMedia('(pointer: coarse)').matches }), hour: () => 12, setHour() {}, east: () => 0, tools: ['Hammer'], tool: () => 0, pickTool() {}, reset() {}, watch() {}, character: !location.search.includes('nobody') })
  Object.assign(window, { ui, look, told, wearFinish, kept: () => save.flush() })
  window.ready = true
</script></body></html>`

const server = await serve(), { chromium } = await loadPlaywright(), browser = await chromium.launch({ headless: true })
const SIZES = [['desktop', { viewport: { width: 1280, height: 800 } }], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }]]
const errors = []
try {
  for (const [size, options] of SIZES) {
    const context = await browser.newContext(options), p = await context.newPage(), asked = []
    p.setDefaultTimeout(20_000)
    p.on('pageerror', (e) => errors.push(String(e)))
    p.on('request', (r) => { const m = /\/page\/faces\/([\w-]+)\.webp$/.exec(new URL(r.url()).pathname); if (m) asked.push(m[1]) })
    await mirrorPage(p)
    await p.route('**/kit/voxelmorphism.css', (r) => r.fulfill({ contentType: 'text/css', body: readFileSync(join(here, 'kit', 'voxelmorphism.css')) }))
    await p.route('**/face-harness*', (r) => r.fulfill({ contentType: 'text/html', body: HARNESS }))
    const open = async (query = '') => {
      await p.goto(`${server.url}/face-harness${query}`)
      await p.waitForFunction(() => window.ready)
      await p.evaluate(() => window.ui.fold(false))
      await p.waitForTimeout(300)
    }
    const there = () => p.waitForFunction(() => { const i = document.querySelector('.face-glass img'); return i && !i.hidden && i.complete && i.naturalWidth === 240 && i.src.endsWith(`/${window.look.mySkin()}.webp`) }).then(() => true, () => false)
    const name = () => p.locator('.face-says b').innerText()
    const worn = () => p.evaluate(() => window.look.mySkin())
    const press = (s) => (size === 'phone' ? p.locator(s).tap() : p.locator(s).click())

    await open()
    const SKINS = await p.evaluate(() => window.look.SKINS)
    check(asked.length === 0 && !await p.locator('.face').isVisible(), `${size}: Settings opens on its first tab, and no portrait is asked for (${asked.length})`)
    await press('#esc-tab-comfort')
    check(await there() && await name() === SKINS[0].name, `${size}: Comfort shows who is worn (${await name()})`)
    await p.waitForTimeout(300)
    check(asked.length === 3 && new Set(asked).size === 3, `${size}: and asks for them and the one on either side, once each (${asked.join(', ')})`)
    if (shots) await p.screenshot({ path: join(shots, `settings-${size}.png`) })

    await press('.face-next')
    check(await worn() === SKINS[1].slug && await name() === SKINS[1].name && await there(), `${size}: a press is worn at once (${await name()})`)
    await press('.face-prev'); await press('.face-prev')
    check(await worn() === SKINS.at(-1).slug, `${size}: back past the first is the last (${await name()})`)
    check((await p.evaluate(() => window.told)).join() === [SKINS[1].slug, SKINS[0].slug, SKINS.at(-1).slug].join(), `${size}: each change is told once`)
    if (size === 'phone') {
      const small = await p.evaluate(() => [...document.querySelectorAll('.face button')].map((b) => b.getBoundingClientRect()).filter((r) => r.width < 44 || r.height < 44).length)
      check(small === 0, 'phone: both keys are 44 px or more')
    } else {
      await p.keyboard.press('Shift+Tab')   // (Any key: a ring is for whoever uses them.)
      await p.locator('.face-glass').focus()
      await p.keyboard.press('Home'); await p.keyboard.press('ArrowRight'); await p.keyboard.press('ArrowDown'); await p.keyboard.press('ArrowLeft')
      check(await worn() === SKINS[1].slug && await p.locator('.face-glass').getAttribute('aria-valuetext') === SKINS[1].name, `the arrows and Home step it, and say who (${await name()})`)
      const ring = await p.evaluate(() => { const g = document.querySelector('.face-glass'), s = getComputedStyle(g); return document.activeElement === g ? `${s.outlineStyle} ${s.outlineWidth}` : `on ${document.activeElement?.className}` })
      check(/^solid ([2-9]|\d\d)/.test(ring), `the glass keeps the focus, with a ring (${ring})`)
      if (shots) await p.screenshot({ path: join(shots, 'settings-ring.png') })
      check(await p.locator('#esc-tab-comfort').getAttribute('aria-selected') === 'true' && await p.locator('.face button[tabindex="0"]').count() === 0, 'the tabs do not hear its arrows, and Tab stops at it once')
    }

    // Every body, in every finish the console may wear.
    const cut = []
    for (const s of SKINS) {
      await p.evaluate((slug) => window.look.setSkin(slug), s.slug)
      if (!await there() || await name() !== s.name) cut.push(`${s.slug}: no picture`)
      if (await p.evaluate(() => { const b = document.querySelector('.face-says b'), f = document.querySelector('.face').getBoundingClientRect(), g = document.querySelector('.face-says').getBoundingClientRect(), r = b.getBoundingClientRect(), k = document.querySelector('.face-next').getBoundingClientRect(); return b.scrollWidth > b.clientWidth + 1 || [...document.querySelectorAll('.face-says *')].some((e) => e.checkVisibility() && e.getBoundingClientRect().right > g.right - 4) || r.right > f.right + 1 || r.bottom > g.bottom - 3 || r.top < g.top + 3 || g.bottom > k.top + 1 })) cut.push(`${s.name}: cut`)
    }
    check(cut.length === 0, `${size}: picked elsewhere, each of the ${SKINS.length} shows here, picture and whole name (${cut.join(', ') || 'none cut'})`)
    if (shots) for (const f of ['glossy-white-ceramic', 'atomic-purple']) {
      await p.evaluate((f) => window.wearFinish(f), f)
      await p.waitForTimeout(400)
      await p.screenshot({ path: join(shots, `settings-${size}-${f}.png`) })
    }

    await p.evaluate(() => { window.look.setSkin('resident-09-bike-messenger'); window.kept() })
    await open()
    await press('#esc-tab-comfort')
    check(await there() && await name() === 'Bike messenger', `${size}: the next visit wears what this one chose (${await name()})`)
    await open('?nobody')
    check(await p.locator('.face').count() === 0 && await p.locator('.fin-chips').count() === 1, `${size}: a page whose player has no body has nothing to choose`)
    await context.close()
  }
  check(errors.length === 0, `no page errors (${errors.join('; ') || 'none'})`)
} finally {
  await browser.close()
  server.stop()
}
console.log(failures.length ? `\nface-settings: ${failures.length} failed` : '\nface-settings: ok')
process.exit(failures.length ? 1 : 0)
