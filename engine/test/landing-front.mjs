// zahynailo.dev's "/" with the realm's first view in it (#708, deploy/landing.mjs, page/landing.ts), as a visitor meets it:
//
// - live (WebGPU): the view comes, the front page's words are hidden, only the landing's code is asked for, PLAY opens
//   voxels.world in a tab of its own (noopener), BLOG leads to /blog/, the radio and the settings gear are there,
//   the sector makers rest once the view is whole, the pool's buffer keeps only what it holds while they do and grows
//   back when more is asked; and the same view on a phone held upright;
// - plain: `?view=2d`, less motion asked for, no WebGPU, and an engine that fails all show the front page, and none of
//   the first three asks for the landing's code;
// - and voxels.world's page (`data-opens="map"`, deploy/assemble.mjs) opens on the map unless `?first=1`.
//
//   node test/landing-front.mjs --site <a folder with "/" laid over: deploy/dist, or site/.dev with the dev server's
//     overlay> [--realm <a sf/build.mjs folder>] [--shots <dir>]
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { arg, CHROME, launchChrome, turn } from './kit.mjs'

const site = resolve(arg('site', '../services/deploy/dist')), realmDir = arg('realm', null) && resolve(arg('realm', null)), shots = arg('shots', null)
if (!existsSync(join(site, 'index.html')) || !readFileSync(join(site, 'index.html'), 'utf8').includes('landing-live')) {
  console.error(`${site} has no landing at "/": node services/deploy/assemble.mjs (or the site's dev server with the engine's landing/)`)
  process.exit(1)
}
if (shots) mkdirSync(shots, { recursive: true })
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.png': 'image/png', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8' }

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
/** Asked for and not in the folder: a stored `.br` copy's miss is page/stored.ts falling back to a file Brotli did not shrink (#2288). */
const notHeld = (p) => !existsSync(join(site, p)) && !(p.endsWith('.br') && existsSync(join(site, p.slice(0, -3))))
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++ }
const seen = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); return !!el && el.checkVisibility() }, selector)

const release = await turn()
const browser = await launchChrome(CHROME)
const host = await serve(site)
try {
  // ── Live ──
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    await context.addInitScript(() => { globalThis.__opened = []; globalThis.open = (...a) => { globalThis.__opened.push(a); return null } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    host.asked.length = 0
    await page.goto(`${host.url}/`)
    await page.waitForFunction(() => globalThis.engine?.seen?.near > 0, null, { timeout: 180_000 })
    await page.waitForFunction(() => !!globalThis.engine?.boards, null, { timeout: 60_000 }).catch(() => null)
    check(await page.evaluate(() => document.documentElement.classList.contains('landing-live')), 'live: the gate chose the view')
    check(!(await seen(page, '.front-column')), 'live: the front page\'s words are hidden')
    check(await seen(page, '.landing-view canvas'), 'live: the view is shown')
    check(host.asked.some((p) => /^\/assets\/landing-[0-9a-f]{8}\.js$/.test(p)), 'live: the landing\'s bundle is asked for')
    check(!host.asked.some((p) => /\/front\/front\.js$/.test(p)), 'live: the front page\'s script is not')
    // (The workers' shared chunks, `c-`, are the realm's files: sf/landing.mjs copies every file the landing's code reaches.)
    check(!host.asked.some((p) => /^\/assets\/main-/.test(p)), 'live: the realm\'s own page bundle is not')
    const missing = host.asked.filter(notHeld)
    check(!missing.length, `live: everything asked for is in the landing's folder${missing.length ? ` (missing: ${missing.slice(0, 5).join(', ')})` : ''}`)
    check(!host.asked.some((p) => /\/(life|cars)\b|cars\.pack|life-/.test(p)), 'live: no street life or cars are asked for')
    // PLAY, as a keyboard or a screen reader presses it (the board's own link, boards.ts), and with Enter.
    const play = page.locator('nav[aria-label="Billboards"] button').first()
    check((await play.count()) === 1, 'live: PLAY is a button of the page')
    await play.evaluate((b) => b.click())
    await play.focus()
    await page.keyboard.press('Enter')
    const opened = await page.evaluate(() => globalThis.__opened)
    check(opened.length === 2 && opened.every((a) => a[0] === 'https://voxels.world/' && a[1] === '_blank' && a[2] === 'noopener'), `live: PLAY opens voxels.world in a tab of its own, noopener (${JSON.stringify(opened)})`)
    check(await page.evaluate(() => !!document.querySelector('nav[aria-label="Billboards"] a[href="/blog/"]')), 'live: BLOG leads to /blog/')
    check(await page.evaluate(() => [...document.querySelectorAll('button')].some((b) => /radio/i.test(b.textContent ?? '') && b.checkVisibility())), 'live: the radio is there')
    check(await page.evaluate(() => !!document.querySelector('button[data-vx-icon="gear"]')?.checkVisibility()), 'live: the settings gear is there')
    await page.waitForFunction(() => globalThis.engine.world.resting, null, { timeout: 60_000 }).catch(() => null)
    check(await page.evaluate(() => globalThis.engine.world.resting && globalThis.engine.world.workers.length === 0), 'live: the sector makers rest once the view is whole')
    if (shots) await page.screenshot({ path: join(shots, 'landing-live.png') })
    // While they rest the pool's buffer keeps only what it holds (world.ts `fit`); asked for more (an egg that moves the
    // eye), the makers are hired again and the buffer grows back first, and the view is drawn from the new one.
    const pool = await page.evaluate(async () => {
      const w = globalThis.engine.world, full = w.options.poolWords * 4, resting = w.poolBuffer.size
      const eye = w.lastEye
      w.update([eye[0] + 4000, eye[1], eye[2]])
      return { full, resting, woke: w.poolBuffer.size, makers: w.workers.length }
    })
    check(pool.resting < pool.full, `live: the resting pool keeps what it holds (${pool.resting / 2 ** 20} of ${pool.full / 2 ** 20} MB)`)
    check(pool.woke === pool.full && pool.makers > 0, `live: asked for more, the makers wake and the pool grows back (${pool.woke / 2 ** 20} MB, ${pool.makers} makers)`)
    await page.waitForFunction(() => globalThis.engine.world.resting, null, { timeout: 120_000 }).catch(() => null)
    check(await page.evaluate(() => globalThis.engine.world.resting), 'live: and rest again once whole')
    check(!errors.length, `live: no page errors${errors.length ? ` (${errors.join('; ')})` : ''}`)
    await context.close()
  }

  // ── Live on a phone held upright (390 px) ──
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    host.asked.length = 0
    await page.goto(`${host.url}/`)
    await page.waitForFunction(() => globalThis.engine?.seen?.near > 0, null, { timeout: 180_000 })
    await page.waitForFunction(() => !!globalThis.engine?.boards, null, { timeout: 60_000 }).catch(() => null)
    await page.waitForFunction(() => globalThis.engine.world.resting, null, { timeout: 90_000 }).catch(() => null)
    check(await seen(page, '.landing-view canvas') && !(await seen(page, '.front-column')), 'phone: the view is shown')
    // A phone's boxes are half a desk's, and ask coarser tiles at the same distance (sf/landing.mjs `GRIDS`): a tile the
    // folder lacks draws as the bare far model.
    const missing = host.asked.filter(notHeld)
    check(!missing.length, `phone: everything asked for is in the landing's folder${missing.length ? ` (${missing.length} missing: ${missing.slice(0, 4).join(', ')})` : ''}`)
    check(await page.evaluate(() => !!document.querySelector('button[data-vx-icon="gear"]')?.checkVisibility() && [...document.querySelectorAll('button')].some((b) => /radio/i.test(b.textContent ?? '') && b.checkVisibility())), 'phone: the radio and the settings gear are there')
    check(!errors.length, `phone: no page errors${errors.length ? ` (${errors.join('; ')})` : ''}`)
    if (shots) await page.screenshot({ path: join(shots, 'landing-phone.png') })
    await context.close()
  }

  // ── Plain ──
  const plainly = async (name, { query = '', options = {}, init = null, fails = false } = {}) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...options })
    if (init) await context.addInitScript(init)
    const page = await context.newPage()
    host.asked.length = 0
    await page.goto(`${host.url}/${query}`)
    if (fails) await page.waitForFunction(() => 'failed' in document.documentElement.dataset, null, { timeout: 60_000 }).catch(() => null)
    await page.waitForFunction(() => !document.documentElement.classList.contains('landing-live') && !!document.querySelector('.front-column')?.checkVisibility(), null, { timeout: 30_000 }).catch(() => null)
    await page.waitForTimeout(1500)
    check(await seen(page, '.front-column'), `${name}: the front page is shown`)
    check(!(await seen(page, '.landing-view canvas')), `${name}: the view is not`)
    check(host.asked.some((p) => /\/front\/front\.js$/.test(p)), `${name}: the front page's script is asked for`)
    if (!fails) check(!host.asked.some((p) => /^\/(assets|releases)\//.test(p)), `${name}: nothing of the landing is asked for`)
    if (shots) await page.screenshot({ path: join(shots, `landing-${name.replace(/\W+/g, '-')}.png`), fullPage: true })
    await context.close()
  }
  await plainly('?view=2d', { query: '?view=2d' })
  await plainly('less motion', { options: { reducedMotion: 'reduce' } })
  await plainly('no WebGPU', { init: () => { delete Navigator.prototype.gpu } })
  await plainly('no adapter', { init: () => { if (navigator.gpu) navigator.gpu.requestAdapter = async () => null }, fails: true })

  // ── voxels.world's page opens on the map ──
  if (realmDir) {
    const world = await serve(realmDir, (html) => html.replace('<html lang="en"', '<html lang="en" data-opens="map"'))
    for (const [query, wanted] of [['', 'picking'], ['?boards=1&first=1', 'idle']]) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
      const page = await context.newPage()
      await page.goto(`${world.url}/sf/index.html${query}`)
      await page.waitForFunction(() => globalThis.engine?.seen?.near > 0 && !!globalThis.engine?.explore, null, { timeout: 180_000 })
      await page.waitForTimeout(2000)
      const state = await page.evaluate(() => globalThis.engine.explore.state)
      check(state === wanted, `voxels.world${query || ' (as published)'}: ${wanted === 'picking' ? 'opens on the map' : 'keeps the first view'} (${state})`)
      if (shots) await page.screenshot({ path: join(shots, `world${query ? '-first' : ''}.png`) })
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
