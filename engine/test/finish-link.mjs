// The finish between the game and the blog (#2436), in real headless Chrome with no GPU and no world. The two are
// different sites, so neither can read what the other keeps: the finish goes along on the links between them.
//   - a finish picked in Settings goes to the blog on Settings' Blog key, as it is when the key is pressed;
//   - a finish brought to the game by a link dresses the HUD and Settings, is kept, and leaves the address clean;
//   - a link with an older pick changes nothing.
//
//   node test/finish-link.mjs
import { chromium } from 'playwright'
import { here, serve } from './kit.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const BLOG = 'https://blog.example/blog/'
const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body><canvas id="c" style="position:fixed;inset:0;width:100vw;height:100vh"></canvas>
<script type="module">
  import { input } from '/page/input.ts'
  import { realmControls } from '/page/realm-ui.ts'
  const ui = realmControls({ march: { day: 1, rain: 0, cloud: 0, fog: 0, front: 0 }, controls: input(document.getElementById('c'), { phone: false }), hour: () => 12, setHour() {}, east: () => 0, tools: ['Hammer'], tool: () => 0, pickTool() {}, reset() {}, watch() {}, blog: '${BLOG}' })
  ui.fold(false)
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  await ctx.route('**/kit/voxelmorphism.css', (route) => route.fulfill({ status: 200, contentType: 'text/css', body: readFileSync(join(here, 'kit', 'voxelmorphism.css')) }))
  await ctx.route('**/__finish-link__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await ctx.route(`${BLOG}**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>blog</title>' }))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(String(e)))
  const open = async (hash = '') => {
    // Another address first: a change of fragment alone does not load a page again.
    await page.goto('about:blank')
    await page.goto(`${server.url}/__finish-link__${hash}`)
    await page.waitForFunction(() => window.__ready === true)
  }
  const worn = () => page.evaluate(() => ({ hud: document.documentElement.getAttribute('data-vx-enclosure'), menu: document.querySelector('#realm-sky').getAttribute('data-vx-enclosure'), tile: document.querySelector('.fin-chip[aria-pressed=true]')?.dataset.finish, kept: JSON.parse(localStorage.getItem('vw.hwBuild'))?.enclosure ?? null, hash: location.hash }))
  const toBlog = async () => {
    await page.click('#esc-tab-system')
    const [blog] = await Promise.all([ctx.waitForEvent('page'), page.click('#realm-sky a.blog')])
    await blog.waitForLoadState()
    const url = blog.url()
    await blog.close()
    return url
  }

  await open()
  check(await toBlog() === BLOG, 'with no finish ever picked, the Blog key opens the plain address')
  for (const id of ['atomic-jade', 'glossy-white-ceramic']) {
    await page.click('#esc-tab-comfort')
    await page.click(`.fin-chip[data-finish="${id}"]`)
    const url = await toBlog()
    check(new RegExp(`^${BLOG}#finish=${id}\\.[0-9a-z]+$`).test(url), `${id} picked in Settings goes to the blog on its link (${url})`)
  }

  // This site's own pick was a moment ago: set back, so that the ones brought here can be newer and older than it.
  await page.evaluate(() => localStorage.setItem('vw.hwBuildAt', '1000'))
  await open(`#finish=atomic-purple.${(2000).toString(36)}`)
  let now = await worn()
  check(now.hud === 'purple-poly' && now.menu === 'purple-poly' && now.tile === 'atomic-purple' && now.kept === 'purple-poly', `a newer pick dresses the HUD and Settings, and is kept (${JSON.stringify(now)})`)
  check(now.hash === '', 'the address is clean again')
  await open(`#finish=prism-poly.${(1500).toString(36)}`)
  now = await worn()
  check(now.hud === 'purple-poly' && now.kept === 'purple-poly' && now.hash === '', `an older pick changes nothing (${JSON.stringify(now)})`)
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join('; ')}` : ''}`)
} finally {
  await browser.close()
  server.stop()
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1) }
console.log('finish-link: ok')
