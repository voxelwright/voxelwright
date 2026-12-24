// The eggs' hardware (page/eggs-look.ts, #2288): the player's row, the line to type on, the lit windows and the YouTube
// form, on a page that loads no stylesheet of the kit's, as zahynailo.dev's front page is, and in the game. No city and
// no GPU: the lockers and the form are the real ones over a stand-in view, the row and the line are eggs.ts's markup.
//   node test/eggs-look.mjs [--shots <folder>] [--desk <still.png>] [--phone <still.png>]
import { chromium } from 'playwright'
import { mkdirSync, readFileSync } from 'node:fs'
import { make } from '../eggs-look.mjs'
import { arg, here, serve } from './kit.mjs'

let bad = 0
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) bad++ }
const read = (path) => readFileSync(`${here}${path}`, 'utf8')
const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })

const { module, gzipped } = await make()
check(read('page/eggs-look-css.ts') === module, 'eggs-look-css.ts is what its sources make (else: node engine/eggs-look.mjs)')
check(gzipped <= 10 * 1024, `the sheet is ${(gzipped / 1024).toFixed(2)} KB gzipped, 10 at most`)
for (const file of ['eggs.ts', 'eggs-lockers.ts', 'youtube-skyline.ts']) check(!/kit\/src\/index\.js|class(?:Name)?\s*=\s*['"`]vx-(?:button|card|well|popover|tooltip)\b/.test(read(`page/${file}`)), `${file} asks for nothing of the voxel kit's`)

const RECENTS = JSON.stringify(['Karl the Fog rolls over the Golden Gate, one hour, no music', 'Cable car bells'].map((title, i) => ({ id: `abcdefghij${i}`, kind: 'video', title, url: `https://www.youtube.com/watch?v=abcdefghij${i}` })))
const LOCKERS = JSON.parse(read('sf/lockers.json'))
const still = (name) => { const file = arg(name, ''); return file && `data:image/png;base64,${readFileSync(file).toString('base64')}` }
const stills = { desk: still('desk'), phone: still('phone') }
const page_ = ({ picture, dark, game }) => `<!doctype html><html class="${game ? '' : 'first'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${game ? ['kit/voxelmorphism', 'page/realm-ui/realm-ui', 'page/play-hud/play-hud'].map((sheet) => `<link rel="stylesheet" href="/${sheet}.css">`).join('') : ''}
<style>body { margin: 0; } canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; background: ${picture ? `url(${picture}) center / cover` : 'linear-gradient(#5f9df0, #cfe4f5 60%, #b9b29f)'}; ${dark ? 'filter: brightness(.16) saturate(.7) hue-rotate(12deg);' : ''} }
#first { position: fixed; inset: 0; pointer-events: none; } #first > * { pointer-events: auto; } #first .corner { position: absolute; left: 16px; bottom: 16px; } #realm { position: fixed; inset: 0; pointer-events: none; }</style>
<canvas></canvas><div id="first"><div class="corner"></div></div><div id="realm"></div>
<script type="module">
import { LINE, PLAYER, dress, keyed, wordKey } from '/page/eggs-look.ts'
import { lockers } from '/page/eggs-lockers.ts'
import { mountYouTubeForm } from '/page/youtube-skyline.ts'
const layer = document.getElementById('first'), canvas = document.querySelector('canvas'), from = new URLSearchParams(location.search)
const put = (cls, markup) => { const e = document.createElement('div'); e.className = 'vx-craft-cheeks ' + cls; dress(e); e.innerHTML = markup; e.hidden = true; layer.append(e); return e }
const player = put('egg-player', PLAYER), line = put('egg-line', LINE)
player.querySelector('.title').href = 'https://www.youtube.com/watch?v=x'
player.querySelector('.title span').textContent = 'Never Gonna Give You Up'
player.querySelector('.at').value = '1:12'; player.querySelector('.of').value = '3:32'
player.querySelector('.seek').style.setProperty('--vx-craft-position', '.34')
for (const word of ['Surprise me', 'Wake up, Neo', 'Bad Apple!!', 'Barrel roll']) { const b = document.createElement('button'); b.type = 'button'; b.className = 'vx-craft-key egg-idea'; b.innerHTML = wordKey(word); line.querySelector('.egg-ideas').append(b) }
const sent = [], opened = [], tallies = []
const make = (corner) => lockers({ canvas, view: () => ({ eye: [0, 0, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: .5 }), still: () => true,
  far: { lockers() {}, lockerHeader() {} }, layer, corner, base: location.origin + '/__eggs__/', title: (egg) => 'The ' + egg, open: (egg) => opened.push(egg),
  last: { egg: 'youtube', title: 'Watch YouTube', panel: mountYouTubeForm((link) => sent.push(link.videoId ?? link.id)) } })
const locks = make(from.has('own') ? false : layer.querySelector('.corner'))
locks.onTally = () => tallies.push(locks.found + '/' + locks.total)
await locks.ready
locks.frame(1)
globalThis.t = { locks, player, line, keyed, sent, opened, tallies }
</script></html>`

const SIZES = {
  desk: { viewport: { width: 1440, height: 810 } },
  phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  wide: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
}
const server = await serve(), browser = await chromium.launch({ headless: true })
/** The page, with what this visitor has opened before. */
async function open(size, o = {}, query = '') {
  const context = await browser.newContext(SIZES[size]), page = await context.newPage()
  page.on('pageerror', (e) => check(false, `${size}: ${e.message}`))
  await page.addInitScript(([seen, recents]) => { localStorage.setItem('village.sf.lockers', JSON.stringify({ seen, found: [] })); if (recents) localStorage.setItem('voxelwright.skyline.youtube', recents) }, [o.seen ?? [], o.recents ?? ''])
  await page.route('**/__eggs__/**', (route) => route.request().url().includes('lockers.json')
    ? route.fulfill({ contentType: 'application/json', body: JSON.stringify(LOCKERS.map((l, i) => ({ ...l, at: [(i - 12) * 6, -10 + (i % 5) * 9, 200] }))) })
    : route.fulfill({ contentType: 'text/html; charset=utf-8', body: page_({ picture: stills[size === 'phone' ? 'phone' : 'desk'], ...o }) }))
  await page.goto(`${server.url}/__eggs__/${query}`)
  await page.waitForFunction(() => globalThis.t)
  return page
}
/** What of `root` can be pressed but is under 44 px (the fader: 28), off the screen, covered or wider than what holds it; what is inside the scrolled grid is scrolled to first. */
const wrong = (page, root) => page.evaluate((root) => [...document.querySelectorAll(`${root}:is(button), ${root} :is(button, input)`)].filter((e) => e.checkVisibility()).flatMap((e) => {
  e.closest('.egg-scroll') && e.scrollIntoView({ block: 'nearest' })
  const r = e.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2), seek = e.closest('.seek') && r.height >= 28 // (one row: the fader shares the keys' 44 px with the title)
  return (seek || (r.width >= 43.9 && r.height >= 43.9)) && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && e.contains(hit) && r.right <= (e.closest('.egg-hw')?.getBoundingClientRect().right ?? innerWidth) + .5 && !(e.closest('.yt-recent-list')?.getBoundingClientRect().right < r.right - .5) ? [] : [`${e.ariaLabel ?? e.textContent} ${Math.round(r.width)}x${Math.round(r.height)} at ${Math.round(r.x)},${Math.round(r.y)}${e.contains(hit) ? '' : ` under ${hit?.className || hit?.tagName}`}`]
}), root)
const fits = async (page, root, what) => { const w = await wrong(page, root); check(!w.length, `${what}: everything in it large enough to press, on the screen and on top${w.length ? ` (${w.join('; ')})` : ''}`) }

try {
  const seen = LOCKERS.filter((l) => !l.find).slice(0, 7).map((l) => l.egg)
  for (const size of Object.keys(SIZES)) for (const dark of [false, true]) {
    const page = await open(size, { dark, seen: dark ? seen : [], recents: dark ? RECENTS : '' }), name = `${size}-${dark ? 'dark' : 'bright'}`
    const shot = async (what) => { await page.waitForTimeout(220); if (shots) await page.screenshot({ path: `${shots}/${name}-${what}.png` }) }
    // the row, open and hidden
    await page.evaluate(() => { t.player.hidden = false })
    await fits(page, '.egg-player', `${name}: the player`)
    const at = () => page.evaluate(() => { const r = document.querySelector('.tuck').getBoundingClientRect(); return [r.x, r.y].map(Math.round) })
    const before = await at()
    // (The light beside the words flickers while they are up, and only then: unseen it had the page restyle and paint every frame, #2590.)
    const flickers = () => page.evaluate(() => document.querySelector('#egg-tip > i').getAnimations().length)
    const unseen = await flickers()
    await page.evaluate(() => { const i = Math.max(0, t.locks.state.lockers.findIndex((l) => l.on && l.on.x > innerWidth * .3 && l.on.y > innerHeight * .4)); t.locks.hover(i); t.locks.frame(.1) })
    const fresh = await page.evaluate(() => document.querySelector('#egg-tip.up > i')?.dataset.state === 'new')
    check(unseen === 0 && await flickers() === (fresh ? 1 : 0), `${name}: the light beside a window's words flickers only while they are up${fresh ? '' : ' (this window has been seen: a steady light)'}`)
    await shot('player')
    await page.evaluate(() => { t.player.classList.add('tucked'); t.keyed(document.querySelector('.tuck'), 'Show the player', 'playing', true) })
    const after = await at()
    check(after.every((v, i) => Math.abs(v - before[i]) <= 2), `${name}: hidden, the player's key stays where it was (${before} and ${after})`)
    await fits(page, '.egg-player', `${name}: the player hidden`)
    await shot('player-hidden')
    // the line
    await page.evaluate(() => { t.player.hidden = true; t.locks.hover(null); t.locks.frame(.1); t.line.hidden = false; t.line.querySelector('input').focus() })
    check(await flickers() === 0, `${name}: the words put away, their light runs no animation`)
    await fits(page, '.egg-line', `${name}: the line`)
    await shot('line')
    // the windows and the form
    await page.evaluate(() => { t.line.hidden = true })
    await fits(page, '.egg-count', `${name}: the key that counts`)
    await page.click('.egg-count')
    await page.waitForTimeout(100) // (the browser says it is open in a task of its own)
    check(await page.evaluate(() => document.querySelector('#egg-windows').matches(':popover-open') && document.querySelector('.egg-count').getAttribute('aria-expanded') === 'true'), `${name}: it opens the grid`)
    await shot('windows')
    await fits(page, '#egg-windows', `${name}: the grid`)
    await page.click('#egg-windows button[data-last]')
    check(await page.evaluate(() => document.activeElement.matches('.yt-input')), `${name}: the last window opens the link form, the focus in it`)
    await page.fill('.yt-input', 'not a link')
    await page.click('.yt-go')
    check(await page.evaluate(() => { const e = document.querySelector('.yt-err').getBoundingClientRect(), s = document.querySelector('.egg-scroll').getBoundingClientRect(); return e.height > 0 && e.top >= s.top && e.bottom <= s.bottom + 1 }), `${name}: a wrong link is told in sight`)
    await shot('youtube')
    await fits(page, '#yt-form', `${name}: the link form`)
    await page.click('.egg-close')
    check(await page.evaluate(() => !document.querySelector('#egg-windows').matches(':popover-open')), `${name}: Close closes it`)
    await page.context().close()
  }

  // A page with a key of its own.
  const own = await open('desk', {}, '?own')
  const all = LOCKERS.length + 1
  const api = await own.evaluate(() => { const was = [t.locks.found, t.locks.total, !!document.querySelector('.egg-count')]; t.locks.show(); return { was, open: document.querySelector('#egg-windows').matches(':popover-open'), last: null } })
  check(String(api.was) === `0,${all},false` && api.open, `corner: false makes no key; found and total say ${api.was.slice(0, 2).join('/')}, show() opens the grid`)
  await own.click('#egg-windows button[data-last]')
  check(String(await own.evaluate(() => t.tallies)) === `0/${all},1/${all}`, `onTally is called as the windows come and as one is opened (${await own.evaluate(() => t.tallies)})`)
  await own.context().close()

  // In the game: the kit's own sheet and the HUD's are there too, and come after; the saved finish is worn.
  for (const size of Object.keys(SIZES)) {
    const game = await open(size, { game: true })
    await game.evaluate(() => { document.documentElement.dataset.hud = 'wheel'; for (const link of document.querySelectorAll('link')) document.head.append(link); document.getElementById('realm').append(t.player, t.line); t.player.hidden = false; if (innerWidth > 1000) t.player.dataset.side = 'left' })
    await game.waitForTimeout(400)
    const laid = await game.evaluate(() => { const c = getComputedStyle(t.player); return { position: c.position, padding: c.paddingLeft, key: getComputedStyle(t.player.querySelector('.pause')).height } })
    check(laid.position === 'absolute' && laid.padding === '16px' && laid.key === '44px', `${size}, gone in: with the kit's sheet after it the player is as it is alone (${JSON.stringify(laid)})`)
    await fits(game, '.egg-player', `${size}, gone in: the player`)
    if (shots) await game.screenshot({ path: `${shots}/game-${size}-player.png` })
    await game.evaluate(async () => { const k = await import('/kit/src/core/hardware-theme.js'); k.saveHardwareBuild({ ...k.HARDWARE_PRESETS['atomic-jade'].build }); t.player.hidden = true; t.line.hidden = false; t.line.querySelector('input').focus() })
    await game.waitForTimeout(150)
    check(await game.evaluate(() => t.line.dataset.vxEnclosure === 'jade-poly'), `${size}, gone in: the line wears the saved finish`)
    await fits(game, '.egg-line', `${size}, gone in: the line`)
    const rows = await game.evaluate(() => new Set([...document.querySelectorAll('.egg-idea')].map((b) => b.offsetTop)).size)
    check(rows === (size === 'phone' ? 2 : 1), `${size}, gone in: the four ideas in ${rows} row${rows > 1 ? 's' : ''}`)
    if (shots) await game.screenshot({ path: `${shots}/game-${size}-line-jade.png` })
    await game.context().close()
  }
} finally { await browser.close(); server.stop() }
console.log(bad ? `${bad} wrong` : 'all ok')
process.exit(bad ? 1 : 0)
