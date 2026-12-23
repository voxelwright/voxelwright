// zahynailo.dev's "/" as a visitor meets it (#708, #2288): the still first, then the live city in its place.
//
// - the still is painted before anything of the engine is asked for, and the city comes in over it: nothing asked for is
//   missing, few files are, and none is the game's;
// - the city is its still's own picture, tile by tile, on a desk, on a very wide window and on an upright phone (its
//   towers whole, its crown lit, its edges filled, its glow there), and the links stay on their signs;
// - with the eggs' videos in the build, a window of the city opens on one and the radio plays;
// - it opens by night for everyone, and an hour set while it loads is the one it goes to; a lost device leaves the still with its links;
// - `?view=2d`, less motion and no WebGPU keep the still and ask for nothing of the engine;
// - and voxels.world's page (`data-opens="map"`, deploy/assemble.mjs) opens on the map unless `?first=1`.
//
//   node heavy.mjs gpu --label landing-front -- node test/landing-front.mjs --site <deploy/dist, or site/.dev with the
//     landing overlaid> [--realm <a sf/build.mjs folder>] [--shots <dir>]
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { arg, CHROME, launchChrome, shotBuffer, turn } from './kit.mjs'
import { mirrorPage } from './lib/mirror.mjs'

const site = resolve(arg('site', '../services/deploy/dist')), realmDir = arg('realm', null) && resolve(arg('realm', null)), shots = arg('shots', null)
if (!existsSync(join(site, 'index.html')) || !/<html[^>]* data-view=/.test(readFileSync(join(site, 'index.html'), 'utf8'))) {
  console.error(`${site} has no live city at "/": node services/deploy/assemble.mjs (or the site's dev build with the engine's landing/)`)
  process.exit(1)
}
if (shots) mkdirSync(shots, { recursive: true })
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' }

/** A host of plain files (symbolic links followed) that writes down what is asked; `page` rewrites the page at `/sf/index.html`. */
function serve(dir, page = (html) => html) {
  const asked = []
  const server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname)
    asked.push(p)
    let file = normalize(join(dir, p))
    if (!file.startsWith(dir + sep) && file !== dir) { res.writeHead(403); return res.end() }
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
    if (!existsSync(file)) { res.writeHead(404); return res.end('not found') }
    let body = readFileSync(file)
    if (p === '/sf/index.html') body = Buffer.from(page(body.toString('utf8')))
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' })
    res.end(body)
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${server.address().port}`, asked, close: () => server.close() })))
}

let failures = 0
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++ }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
/** The dev build's reload script, which asks a server this is not. */
const ENGINE = /^\/(assets|releases|bay)\/|^\/view-|^\/current\.json/

const release = await turn()
const browser = await launchChrome(CHROME)
const host = await serve(site)
const DESK = { viewport: { width: 1280, height: 720 } }, WIDE = { viewport: { width: 2720, height: 1036 } }, PHONE = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }

/** The page opened in a visitor's own browser: `kept` what is in its storage, `init` run before the page's scripts. */
async function visit({ options = DESK, query = '', kept = {}, init = null, mirror = true } = {}) {
  const context = await browser.newContext(options), page = await context.newPage(), errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  // (Kept once: a page opened again finds what the visit before it left.)
  await page.addInitScript((kept) => { if (!localStorage.length) for (const [k, v] of Object.entries(kept)) localStorage.setItem(k, v) }, kept)
  // (The still's own paint: the browser's "largest paint" leaves out a picture that fills the window.)
  await page.addInitScript(() => new MutationObserver((_, o) => { const img = document.querySelector('#still img'); if (img) { img.setAttribute('elementtiming', 'still'); o.disconnect() } }).observe(document, { childList: true, subtree: true }))
  if (init) await page.addInitScript(init)
  if (mirror) await mirrorPage(page)
  host.asked.length = 0
  await page.goto(`${host.url}/${query}`)
  return { page, errors, context }
}
const state = (page) => page.evaluate(() => ({
  still: document.documentElement.dataset.still, live: 'live' in document.documentElement.dataset, fog: !!document.getElementById('fog'),
}))
const until = async (page, f, ms) => page.waitForFunction(f, null, { timeout: ms }).then(() => true, () => false)
const comes = (page) => until(page, () => 'live' in document.documentElement.dataset && !document.getElementById('fog'), 90_000)
const stays = (page) => until(page, () => !document.getElementById('fog'), 20_000)
const links = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('a[data-sign]')].filter((a) => a.checkVisibility()).map((a) => { const r = a.getBoundingClientRect(); return [a.dataset.sign, [r.x + r.width / 2, r.y + r.height / 2, r.width, r.height]] })))

const bench = await (await browser.newContext()).newPage()
/** How far two pictures are apart: the mean difference of a channel (0 to 255) over the page, and how many tiles of 24 by 14 are more than 30 apart. */
const apart = (a, b) => bench.evaluate(async ([a, b]) => {
  const COLS = 24, ROWS = 14, SIDE = 16
  const read = async (url) => {
    const image = new Image(); image.src = url; await image.decode()
    const c = new OffscreenCanvas(COLS * SIDE, ROWS * SIDE), pen = c.getContext('2d'); pen.imageSmoothingQuality = 'high'; pen.drawImage(image, 0, 0, c.width, c.height)
    return pen.getImageData(0, 0, c.width, c.height).data
  }
  const [p, q] = [await read(a), await read(b)], tiles = new Float64Array(COLS * ROWS)
  for (let i = 0; i < p.length; i += 4) {
    const at = i / 4, tile = Math.floor(Math.floor(at / (COLS * SIDE)) / SIDE) * COLS + Math.floor((at % (COLS * SIDE)) / SIDE)
    tiles[tile] += (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2])) / 3 / (SIDE * SIDE)
  }
  return { mean: tiles.reduce((s, v) => s + v, 0) / tiles.length, far: tiles.filter((v) => v > 30).length }
}, [a, b].map((png) => `data:image/png;base64,${png.toString('base64')}`))
/** The picture under the page's own controls and links, which change as the city comes in. */
const bare = async (page, shoot) => {
  const style = await page.addStyleTag({ content: 'body > :not(main), .signs, .words { visibility: hidden !important }' })
  try { return await shoot() } finally { await style.evaluate((el) => el.remove()) }
}
const put = (name, png) => { if (shots) writeFileSync(join(shots, `${name}.png`), png) }

try {
  // ── The still, then the city, at three shapes ──
  for (const [name, options] of [['desk', DESK], ['wide', WIDE], ['phone', PHONE]]) {
    const plain = await visit({ options, query: '?view=2d' })
    await stays(plain.page)
    await sleep(600)
    const still = await bare(plain.page, () => plain.page.screenshot()), stood = await links(plain.page)
    put(`${name}-still`, still)
    await plain.context.close()

    const { page, errors, context } = await visit({ options, kept: { 'vx-theme': 'light' } })
    const first = host.asked.findIndex((p) => ENGINE.test(p)), picture = host.asked.findIndex((p) => /\/stills\/night-/.test(p))
    check(picture >= 0 && (first < 0 || picture < first), `${name}: the night's still is asked for before anything of the engine`)
    const painted = await page.evaluate(() => new Promise((ok) => { new PerformanceObserver((l) => ok(l.getEntries()[0].renderTime)).observe({ type: 'element', buffered: true }); setTimeout(() => ok(Infinity), 10_000) }))
    check(painted < 1500, `${name}: the picture is up at ${Math.round(painted)} ms`)
    const came = await comes(page)
    check(came, `${name}: the live city comes in and the fog is gone`)
    await sleep(2500)
    const live = await bare(page, () => shotBuffer(page)), stand = await links(page)
    put(`${name}-live`, live)
    const d = await apart(still, live)
// (The live one flies banners, runs its neon and has no resampling: 0 to 4 tiles. Moved by a hundredth: 14 to 68.)
    check(d.mean < 12 && d.far <= 8, `${name}: the city is its still's picture (${d.mean.toFixed(1)} of 255 apart, ${d.far} of 336 tiles more than 30)`)
    const placed = (stand, when) => {
      const far = Object.entries(stood).map(([id, a]) => [stand[id] ? Math.hypot(a[0] - stand[id][0], a[1] - stand[id][1]) : Infinity, id]).sort((a, b) => b[0] - a[0])
      check(far.length >= 6 && far[0][0] < 0.012 * options.viewport.width, `${name}: ${when} the links are on their signs (${far.length} of them, ${far[0][1]} the farthest off, ${far[0][0].toFixed(1)} px)`)
    }
    placed(stand, 'in the live city')
    await until(page, () => performance.getEntriesByType('resource').some((r) => /\/assets\/extras-/.test(r.name)), 30_000)
    await sleep(4000)
    placed(await links(page), 'with the extras in,')
    // (A stored `.br` copy's miss is page/stored.ts falling back to a file Brotli did not shrink.)
    const missing = host.asked.filter((p) => !existsSync(join(site, p)) && !(p.endsWith('.br') && existsSync(join(site, p.slice(0, -3)))))
    check(!missing.length, `${name}: everything asked for is there${missing.length ? ` (missing: ${missing.slice(0, 5).join(', ')})` : ''}`)
    check(host.asked.length <= 110, `${name}: ${host.asked.length} requests in all`)
    check(!host.asked.some((p) => /\/assets\/main-|\/(life|cars)\b|cars\.pack|life-/.test(p)), `${name}: none is the game's`)
    check(!errors.length, `${name}: no page errors${errors.length ? ` (${errors.join('; ')})` : ''}`)
    if (name === 'desk') {
      const play = await page.evaluate(() => { const a = document.querySelector('a[data-sign=explore]'); return [a.href, a.target, a.rel] })
      check(play.join() === 'https://voxels.world/,_blank,noopener', `PLAY opens voxels.world in a tab of its own (${play})`)
      check((await state(page)).still === 'night', 'and it is night, whatever theme the blog has')
    }
    await context.close()
  }

  // ── Night for everyone, and an hour set while the city loads ──
  {
    const { page, context } = await visit({ kept: { 'vx-sky': 'light', 'vx-theme': 'light' } })
    check((await state(page)).still === 'night', 'someone who had chosen Light here before comes to the night too')
    await page.click('[data-home=settings]')
    check(await page.locator('[data-sky]').count() === 0, 'there is no switch for the sky')
    await page.locator('[data-home=hour]').fill('17.25')
    check(await until(page, () => document.documentElement.dataset.still === 'evening', 5000), 'a quarter past five, set while it loads: the still is the evening\'s')
    await comes(page)
    check(await until(page, () => document.querySelector('[data-home=hour]').getAttribute('aria-valuetext') === '17:15', 10_000), 'and the city goes round to it')
    await page.reload()
    check((await state(page)).still === 'night', 'and it is not kept: the next visit opens by night')
    await context.close()
  }

  // ── What may be found, and the radio (a build with the eggs' videos; without them their keys stay away) ──
  if (existsSync(join(site, 'eggs/lockers.json')) && /data-egg-media/.test(readFileSync(join(site, 'index.html'), 'utf8'))) {
    const { page, errors, context } = await visit()
    const card = '[aria-label="The windows that hold something"]'
    check(await page.waitForSelector('[data-home=secrets]', { state: 'visible', timeout: 90_000 }).then(() => true, () => false), 'the key to what is hidden in the city comes with the extras')
    const count = () => page.evaluate(() => document.querySelector('[data-home=count]').textContent), before = await count()
    await page.click('[data-home=secrets]')
    await sleep(800)
    const squares = await page.locator(`${card} button`).count()
    put('eggs-card', await shotBuffer(page))
    // (A window not opened yet is shown where it is; asked again while it is, it opens.)
    const fresh = await page.locator(`${card} button[data-slot]`).evaluateAll((all) => all.findIndex((b) => b.getAttribute('aria-label').startsWith('Something new')))
    await page.locator(`${card} button[data-slot="${fresh}"]`).click()
    await sleep(600)
    await page.click('[data-home=secrets]')
    await page.locator(`${card} button[data-slot="${fresh}"]`).click()
    await sleep(6000)
    put('eggs-open', await shotBuffer(page))
    check(squares > 2 && before.startsWith('0/') && (await count()).startsWith('1/'), `a window opens and is counted (${squares} squares, ${before} to ${await count()})`)
    check(host.asked.some((p) => /^\/eggs\/.*\.(mp4|m4a)$/.test(p)), 'and its video or sound is asked for')
    await page.keyboard.press('Escape')
    await sleep(500)
    await page.click('[data-home=radio]')
    await sleep(2500)
    const radio = await page.evaluate(() => [document.querySelector('[data-home=radio]').getAttribute('aria-pressed'), document.querySelector('[data-home=station]').textContent, document.querySelector('[data-home=title]').textContent])
    put('radio', await shotBuffer(page))
    check(radio[0] === 'true' && radio[1] && radio[2], `the radio plays (${radio.slice(1).join(', ')})`)
    check(!errors.length, `and no page error${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── The device lost ──
  {
    const { page, errors, context } = await visit({ init: () => { const ask = GPUAdapter.prototype.requestDevice; GPUAdapter.prototype.requestDevice = async function (...a) { return (globalThis.__device = await ask.apply(this, a)) } } })
    const stood = await links(page)
    await comes(page)
    await page.evaluate(() => globalThis.__device.destroy())
    await until(page, () => !('live' in document.documentElement.dataset), 10_000)
    const stand = await links(page), off = Math.max(...Object.entries(stood).map(([id, a]) => Math.hypot(a[0] - (stand[id]?.[0] ?? 1e9), a[1] - (stand[id]?.[1] ?? 1e9))))
    check(!(await state(page)).live && off < 1 && await page.evaluate(() => document.getElementById('city').hidden), `the device lost: the still again, its links where they were (${off.toFixed(1)} px off)`)
    check(!errors.length, `and no page error${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── The still alone ──
  for (const [name, how] of [['?view=2d', { query: '?view=2d' }], ['less motion', { options: { ...DESK, reducedMotion: 'reduce' } }], ['no WebGPU', { init: () => { delete Navigator.prototype.gpu } }]]) {
    const { page, errors, context } = await visit({ ...how, mirror: false })
    const cleared = await stays(page)
    await sleep(1500)
    check(cleared && !(await state(page)).live && Object.keys(await links(page)).length >= 6, `${name}: the still, its links, and no fog left`)
    const asked = host.asked.filter((p) => ENGINE.test(p))
    check(!asked.length, `${name}: nothing of the engine is asked for${asked.length ? ` (${asked.slice(0, 3)})` : ''}`)
    check(!errors.length, `${name}: no page errors${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── voxels.world's page opens on the map ──
  // (Without the arrival, which has checks of its own, and without a new player's opening mission.)
  if (realmDir) {
    const world = await serve(realmDir, (html) => html.replace('<html lang="en"', '<html lang="en" data-opens="map"'))
    for (const [query, wanted] of [['?arrival=0', 'picking'], ['?boards=1&first=1', 'idle']]) {
      const context = await browser.newContext(DESK), page = await context.newPage()
      await page.goto(`${world.url}/sf/index.html${query}`)
      await page.waitForFunction(() => globalThis.engine?.seen?.near > 0 && !!globalThis.engine?.explore, null, { timeout: 180_000 })
      await page.waitForTimeout(2000)
      const at = await page.evaluate(() => globalThis.engine.explore.state)
      check(at === wanted, `voxels.world${query}: ${wanted === 'picking' ? 'opens on the map' : 'keeps the first view'} (${at})`)
      await context.close()
    }
    world.close()
  }
} finally {
  host.close()
  await browser.close()
  release()
}
console.log(failures ? `FAILED: ${failures} check(s)` : 'landing-front: all passed')
process.exit(failures ? 1 : 0)
