// zahynailo.dev's "/" as a visitor meets it (#708, #2288): the still first, then the live city in its place.
//
// - the still is painted before anything of the engine is asked for, and the city comes in over it: nothing asked for is
//   missing, few files are, and none is the game's;
// - the city is its still's own picture, tile by tile, on a desk, on a very wide window and on an upright phone (its
//   towers whole, its crown lit, its edges filled, its glow there), and the links stay on their signs;
// - with the eggs' videos in the build, a window of the city opens on one, from the card and pressed in the picture, a
//   banner plane answers a press, and the radio plays;
// - a video typed to the city is on drones in the open sky as well as on the windows, and the Window glow keys change
//   the windows beside it and are kept; a YouTube link's player shows through both;
// - a sign pressed is flown to and asks before it opens a tab: this page stays, nothing more is fetched for it;
// - a meter says how far the city has come and when it is there, and the fog goes with it;
// - it opens by night for everyone, and an hour set while it loads is the one it goes to; a lost device leaves the still with its links;
// - `?view=2d`, less motion and no WebGPU keep the still and ask for nothing of the engine;
// - and voxels.world's page (`data-opens="map"`, deploy/assemble.mjs) opens on the map unless `?first=1`.
//
//   node heavy.mjs gpu --label landing-front -- node test/landing-front.mjs --site <deploy/dist, or site/.dev with the
//     landing overlaid> [--realm <a sf/build.mjs folder>] [--shots <dir>]
//     [--only picture,sky,wait,signs,eggs,video,youtube,press,lost,still,world] (all of it takes six minutes: a change to one part runs that part)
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

const PARTS = ['picture', 'sky', 'wait', 'signs', 'eggs', 'video', 'youtube', 'press', 'lost', 'still', 'world'], only = arg('only', '')?.split(',').filter(Boolean) ?? []
const unknown = only.filter((p) => !PARTS.includes(p))
if (unknown.length) { console.error(`no such part: ${unknown.join(', ')} (${PARTS.join(', ')})`); process.exit(1) }
const part = (name) => !only.length || only.includes(name)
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
/** The city's own answer to the pointer, looked for over a part of the window (shares of it): where the picture says it can be pressed. */
const findPress = async (page, [x0, y0, x1, y1], step = 9) => {
  const { width, height } = page.viewportSize()
  for (let round = 0; round < 6; round++) for (let y = y0 * height; y < y1 * height; y += step) for (let x = x0 * width; x < x1 * width; x += step) {
    await page.mouse.move(x, y)
    if (await page.evaluate(([x, y]) => { const c = document.getElementById('city'); return document.elementFromPoint(x, y) === c && c.style.cursor === 'pointer' }, [x, y])) return [x, y]
  }
  return null
}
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
/** What a video does to a desk's picture: the share of small patches of open sky between the pyramid and PLAY that are not
 * smooth, and how much colour (0 to 255) the windows left and right of the picture's band have; and the shares of magenta pixels in
 * that band (`through`) and in the sky over it (`above`). */
const look = (png) => bench.evaluate(async (url) => {
  const image = new Image(); image.src = url; await image.decode()
  const c = new OffscreenCanvas(1280, 720), pen = c.getContext('2d'); pen.drawImage(image, 0, 0, 1280, 720)
  const at = (x, y, w, h) => pen.getImageData(x, y, w, h).data, SIDE = 16
  let dotted = 0, patches = 0, colour = 0, n = 0
  for (let y = 84; y + SIDE <= 180; y += SIDE) for (let x = 416; x + SIDE <= 672; x += SIDE) {
    const d = at(x, y, SIDE, SIDE)
    let low = 255, high = 0
    for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i + 1] + d[i + 2]) / 3; low = Math.min(low, v); high = Math.max(high, v) }
    patches++
    if (high - low > 14) dotted++
  }
  for (const x of [10, 1040]) { const d = at(x, 340, 230, 200); for (let i = 0; i < d.length; i += 4) { colour += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]); n++ } }
  const magenta = (x, y, w, h) => { const d = at(x, y, w, h); let k = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 130 && d[i + 2] > 105 && d[i + 1] < 90 && d[i] - d[i + 1] > 90) k++; return k / (w * h) }
  return { dotted: dotted / patches, colour: colour / n, through: magenta(300, 80, 600, 350), above: magenta(300, 4, 400, 50) }
}, `data:image/png;base64,${png.toString('base64')}`)
/** The picture under the page's own controls and links, which change as the city comes in. */
const bare = async (page, shoot) => {
  const style = await page.addStyleTag({ content: 'body > :not(main), .signs, .words { visibility: hidden !important }' })
  try { return await shoot() } finally { await style.evaluate((el) => el.remove()) }
}
const put = (name, png) => { if (shots) writeFileSync(join(shots, `${name}.png`), png) }

try {
  // ── The still, then the city, at three shapes ──
  if (part('picture')) for (const [name, options] of [['desk', DESK], ['wide', WIDE], ['phone', PHONE]]) {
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
  if (part('sky')) {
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

  // ── The wait: a meter that fills, and is gone with the fog once the city is there ──
  if (part('wait')) {
    const { page, context } = await visit({ mirror: false })
    const said = await page.evaluate(() => new Promise((ok) => {
      const out = [], word = document.querySelector('[data-home=wait-word]'), meter = document.querySelector('[data-home=wait-meter]'), box = document.querySelector('[data-home=wait]'), t0 = performance.now()
      const look = () => {
        if (box.checkVisibility()) out.push([word.textContent, Number(meter.getAttribute('aria-valuenow')), 'live' in document.documentElement.dataset, !!document.getElementById('fog')])
        if ((out.length && !box.checkVisibility()) || performance.now() - t0 > 90_000) ok(out); else setTimeout(look, 50)
      }
      look()
    }))
    const loading = said.filter(([w]) => w === 'Loading city'), ready = said.filter(([w]) => w === 'Ready')
    check(loading.length > 5 && loading.every(([, n], i) => i === 0 || n >= loading[i - 1][1]), `the meter fills and never goes back (${[...new Set(loading.map((l) => l[1]))].join(', ')})`)
    check(ready.length > 5 && ready.every(([, n, live, fog]) => n === 100 && live && !fog), 'it says Ready once the city stands and the fog is gone, and not before')
    check(await page.locator('[data-home=radio]').isVisible(), 'then the radio takes its place')
    await context.close()
  }

  // ── A sign is flown to, and asks ──
  if (part('signs')) {
    const { page, errors, context } = await visit()
    await comes(page)
    await until(page, () => document.querySelector('[data-home=wait]').hidden, 60_000)
    const words = await page.evaluate(() => { getSelection().selectAllChildren(document.querySelector('.signs')); return [...document.querySelectorAll('a[data-sign] *')].map((el) => el.getBoundingClientRect()).every((r) => r.width <= 1 && r.height <= 1) && [...document.querySelectorAll('a[data-sign]')].every((a) => ![...a.childNodes].some((n) => n.nodeType === 3)) && getComputedStyle(document.querySelector('a[data-sign]')).userSelect === 'none' })
    check(words, 'no words of a link show over its sign, selected or dragged')
    const before = host.asked.length, home = await links(page), card = page.locator('[data-home=leave]')
    for (const id of ['github', 'blog']) {
      await page.mouse.click(home[id][0], home[id][1])
      const asks = await card.waitFor({ state: 'visible', timeout: 8000 }).then(() => true, () => false)
      check(asks && new URL(page.url()).pathname === '/', `${id}: the eye goes to the sign and a card asks, on this page`)
      const at = (await links(page))[id], { width, height } = page.viewportSize()
      check(!!at && Math.abs(at[0] - width / 2) < 0.05 * width && at[1] > 0.2 * height && at[1] < 0.6 * height && at[2] > 0.12 * width, `${id}: the sign stands large in the middle (${at?.slice(0, 3).map(Math.round)})`)
      await sleep(600)
      put(`sign-${id}`, await shotBuffer(page))
      const go = await page.locator('[data-home=leave-go]').evaluate((a) => [a.target, a.href])
      check(go[0] === '_blank' && go[1] === await page.locator(`a[data-sign=${id}]`).evaluate((a) => a.href), `${id}: its key opens the sign's address in a tab of its own (${go[1]})`)
      if (id === 'github') await page.keyboard.press('Escape'); else await page.click('[data-home=leave-back]')
      check(!await card.isVisible(), `${id}: the card is put away`)
      await sleep(2800)
      const back = await links(page)
      check(Math.hypot(back[id][0] - home[id][0], back[id][1] - home[id][1]) < 1, `${id}: and the eye is back in the park`)
    }
    check(host.asked.length - before <= 2, `the flights fetch nothing of the city (${host.asked.length - before} files)`)
    check(!errors.length, `no page errors in flight${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── What may be found, and the radio (a build with the eggs' videos; without them their keys stay away) ──
  if (part('eggs') && existsSync(join(site, 'eggs/lockers.json')) && /data-egg-media/.test(readFileSync(join(site, 'index.html'), 'utf8'))) {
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
    // (Below, the same by a press on the picture itself: the links' layer once lay over all of it.)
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

  // ── A video on the city: windows, drones between the towers, and what the windows under it do ──
  if (part('video') && /data-egg-media/.test(readFileSync(join(site, 'index.html'), 'utf8'))) {
    const { page, errors, context } = await visit()
    await page.waitForSelector('[data-home=secrets]', { state: 'visible', timeout: 90_000 })
    await page.click('[data-home=settings]')
    const glow = () => page.evaluate(() => [...document.querySelectorAll('[data-glow]')].filter((b) => b.checkVisibility() && b.getAttribute('aria-pressed') === 'true').map((b) => b.dataset.glow).join())
    check(await glow() === 'ambilight', `the settings have the window glow, Ambient at first (${await glow()})`)
    await page.click('[data-home=close]')
    const bareSky = (await look(await shotBuffer(page))).dotted
    await page.keyboard.press('Slash')
    await page.keyboard.type('rickroll')
    await page.keyboard.press('Enter')
    await sleep(5000)
    // (Several frames: the video has dark ones, and the equalizer its quiet ones.)
    const most = async () => {
      const seen = []
      for (let i = 0; i < 5; i++) { seen.push(await look(await shotBuffer(page))); await sleep(700) }
      return { dotted: Math.max(...seen.map((s) => s.dotted)), colour: Math.max(...seen.map((s) => s.colour)) }
    }
    const playing = await most()
    put('video', await shotBuffer(page))
    check(bareSky < 0.2 && playing.dotted > 0.7, `the video is on drones in the open sky too (${Math.round(100 * bareSky)} to ${Math.round(100 * playing.dotted)} of 100 patches dotted)`)
    const choose = async (id) => { await page.click('[data-home=settings]'); await page.click(`[data-glow=${id}]`); await page.click('[data-home=close]'); await sleep(1500); return most() }
    const eq = await choose('equalizer')
    put('video-eq', await shotBuffer(page))
    const off = await choose('off')
    put('video-off', await shotBuffer(page))
    check(eq.colour > 1.4 * off.colour, `EQ lights the windows beside the picture, Off does not (colour ${eq.colour.toFixed(1)} to ${off.colour.toFixed(1)})`)
    await page.reload()
    await page.waitForSelector('[data-home=secrets]', { state: 'visible', timeout: 90_000 })
    await page.click('[data-home=settings]')
    check(await glow() === 'off', `and the choice is kept (${await glow()})`)
    check(!errors.length, `and no page error${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── A YouTube link: its player is behind the canvas and shows through the windows and the drones (a player of the check's own, all magenta) ──
  if (part('youtube') && existsSync(join(site, 'eggs/lockers.json'))) {
    const player = () => {
      globalThis.__vwYouTubePlayerFactory = (cfg) => {
        cfg.host.style.background = '#ff00d4'
        const still = () => {}, says = { getCurrentTime: () => 1, getDuration: () => 213, getPlayerState: () => 1, isMuted: () => false, getVideoData: () => ({ video_id: cfg.source.id, title: 'A test clip', author: 'Test' }) }
        setTimeout(() => { cfg.onReady(); cfg.onStateChange(1) }, 50)
        return { loadVideoById: still, loadPlaylist: still, playVideo: still, pauseVideo: still, stopVideo: still, seekTo: still, mute: still, unMute: still, destroy: still, ...says }
      }
    }
    const { page, errors, context } = await visit({ init: player })
    await page.waitForSelector('[data-home=secrets]', { state: 'visible', timeout: 90_000 })
    const before = (await look(await shotBuffer(page))).through
    await page.keyboard.press('Slash')
    await page.keyboard.type('https://www.youtube.com/watch?v=jNQXAC9IVRw')
    await page.keyboard.press('Enter')
    await sleep(5000)
    const png = await shotBuffer(page), { through, above } = await look(png)
    put('youtube', png)
    check(before < 0.01 && through > 0.08 && above < 0.01, `a YouTube link's picture shows through the windows and the drones, and not above them (${(100 * before).toFixed(1)} to ${(100 * through).toFixed(1)} of 100 pixels, ${(100 * above).toFixed(1)} above)`)
    check(!errors.length, `and no page error${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── The city itself, pressed between its signs: a lit window and a banner plane ──
  if (part('press') && existsSync(join(site, 'eggs/lockers.json'))) {
    const { page, errors, context } = await visit()
    await page.waitForSelector('[data-home=secrets]', { state: 'visible', timeout: 90_000 })
    // (Whoever answers a press on the picture stops it there: one that gets as far as this was answered by nobody.)
    await page.evaluate(() => { globalThis.__unheard = 0; addEventListener('click', () => { globalThis.__unheard++ }, true) })
    // (Left of PLAY, whose own edge is pressed too.)
    const plane = await findPress(page, [0.02, 0.03, 0.5, 0.2])
    if (plane) await page.mouse.click(...plane)
    await sleep(700)
    put('plane-pressed', await shotBuffer(page))
    check(plane && await page.evaluate(() => globalThis.__unheard) === 0, `a banner plane answers a press (at ${plane?.map(Math.round)})`)
    await page.keyboard.press('Escape')
    await sleep(1500)
    const window_ = await findPress(page, [0.05, 0.45, 0.95, 0.8], 7), count = () => page.evaluate(() => document.querySelector('[data-home=count]').textContent), had = Number((await count()).split('/')[0])
    if (window_) await page.mouse.click(...window_)
    await sleep(5000)
    put('window-pressed', await shotBuffer(page))
    check(window_ && Number((await count()).split('/')[0]) === had + 1, `a lit window pressed in the picture opens (at ${window_?.map(Math.round)}, ${await count()})`)
    check(!errors.length, `and no page error${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── The device lost ──
  if (part('lost')) {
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
  if (part('still')) for (const [name, how] of [['?view=2d', { query: '?view=2d' }], ['less motion', { options: { ...DESK, reducedMotion: 'reduce' } }], ['no WebGPU', { init: () => { delete Navigator.prototype.gpu } }]]) {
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
  if (part('world') && realmDir) {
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
